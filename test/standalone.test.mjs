import test, {after, afterEach, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync,execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {createCore} from '../lib/standalone/core.mjs';
import {browserProbe,classify,finishProbe} from '../lib/standalone/ego-driver.mjs';
import {startService} from '../lib/standalone/service.mjs';
import {endpoint,endpointFile,request} from '../lib/standalone/client.mjs';
import {coordinator} from '../lib/coordination.mjs';
import {accountsPath,readAccounts,writeAccounts} from '../lib/store.mjs';
import {acquireAccountLock} from '../lib/locks.mjs';
import {ensureEgoProfile} from '../lib/ego-lifecycle.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'shop-standalone-'));
const root = fileURLToPath(new URL('../',import.meta.url));
const cli = join(root,'bin','shelfhub-accounts.mjs');
const profile = 'Profile 1';
const add = {name:'测试店',platform:'pdd',profileId:profile};
const origin = 'chrome-extension://' + 'b'.repeat(32);
const err = code => e => e.code === code;
let db, core, driver, shop, log;
beforeEach(() => {
  process.env.DSH_SHOP_ACCOUNTS_DIR = mkdtempSync(join(tmp,'dir-'));
  db = coordinator(process.env.DSH_SHOP_ACCOUNTS_DIR);
  log = [];
  driver = {
    profiles: async () => [{id:'Default',name:'个人',isDefault:true},{id:profile,name:'店铺一'},{id:'Profile 2',name:'店铺二'}],
    async visit(row,action,opts) {
      log.push({action,opts});
      return {status:'verified',environment:{language:'zh-CN',...(opts.ip && {ip:'192.0.2.8'})}};
    }
  };
  core = createCore({driver});
  shop = async () => (await core.run('list')).accounts[0];
});
// Windows cannot remove a test directory while SQLite still holds the file.
afterEach(() => db.close());
after(() => {
  delete process.env.DSH_SHOP_ACCOUNTS_DIR;
  rmSync(tmp,{recursive:true,force:true});
});

test('全平台独占、默认配置、重复店名、非法类型', async () => {
  await assert.rejects(core.run('add',{...add,profileId:'Default'}),err('PROFILE'));
  await assert.rejects(core.run('add',{...add,accountType:'buyer'}),err('PLATFORM'));
  await core.run('add',add);
  await assert.rejects(core.run('add',{...add,platform:'taobao'}),err('SHARED'));
  await assert.rejects(core.run('add',{...add,profileId:'Profile 2'}),err('DUPLICATE'));
  assert.equal(log.length,0);
  const copy = readAccounts().accounts;
  assert.throws(() => writeAccounts([...copy,{id:'acc_jd_1',platform:'jd',egoProfile:profile}]),/独占/);
});

test('旧插件记录需绑定，保护旧字段，清单和审计不输出登录资料',async () => {
  const id = 'acc_taobao_110';
  writeAccounts([{id,name:'老店',platform:'taobao',loginName:'sensitive',note:'sensitive',egoProfile:profile}]);
  const old = await shop();
  assert.equal(old.managed,false);
  await assert.rejects(core.run('check',{id}),err('INACTIVE'));
  const edited = await core.run('update',{id,version:old.version,profileId:profile});
  assert.equal(edited.managed,true);
  assert.equal(readAccounts().accounts[0].note,'sensitive');
  assert.doesNotMatch(JSON.stringify([edited,await core.run('history')]),/sensitive/);
  await assert.rejects(core.run('update',{id,version:old.version,name:'改名'}),err('CONFLICT'));
  assert.equal((await shop()).name,'老店');
});

test('破损文件不重写，停用与恢复不动 Profile',async () => {
  const created = await core.run('add',add);
  const paused = await core.run('pause',created);
  await assert.rejects(core.run('check',created),err('INACTIVE'));
  const resumed = await core.run('resume',paused);
  assert.equal(resumed.profileId,profile);
  writeFileSync(accountsPath(),'{bad');
  await assert.rejects(core.run('add',add),err('BAD_DATA'));
  assert.equal(readFileSync(accountsPath(),'utf8'),'{bad');
});

test('配置丢失、重名替换、磁盘旧缓存不能让管理端静默改绑',async () => {
  const created = await core.run('add',add);
  const row = readAccounts().accounts[0];
  for (const profiles of [[],[{id:profile,name:'改名'}],[{id:'Profile 6',name:'店铺一'}]]) {
    driver.profiles = async () => profiles;
    await assert.rejects(core.run('open',created),err('PROFILE'));
    await assert.rejects(ensureEgoProfile(row,{egoInfo:{profilesOk:true,profiles}}),/配置/);
  }
  await assert.rejects(ensureEgoProfile(row,{egoInfo:{profilesSource:'disk',profilesOk:true,
    profiles:[{id:profile,name:'店铺一'}]}}),/配置/);
  assert.equal((await shop()).profileId,profile);
  assert.equal(log.length,0);
});

test('身份核对拒绝相似域名、多个名称、登录页和验证页',() => {
  const evidence = {address:'https://mms.pinduoduo.com/home/',count:1,exact:true};
  assert.equal(classify(add,evidence),'verified');
  for (const [changes,status] of [
    [{address:'https://mms.pinduoduo.com.other.example/home'},'unknown'],
    [{address:'https://mms.pinduoduo.com/login/'},'login'],[{count:2},'unknown'],
    [{exact:false},'mismatch'],[{verification:true},'challenge']])
    assert.equal(classify(add,{...evidence,...changes}),status);
});

test('环境变化会阻止占用，显式确认基准后可用，IP 默认关闭',async () => {
  const {id} = await core.run('add',add);
  const sample = await core.run('inspect',{id});
  assert.equal(log.at(-1).opts.ip,false);
  await core.run('baseline',sample);
  driver.visit = async () => ({status:'verified',environment:{language:'en'}});
  await assert.rejects(core.run('acquire',{id}),err('DRIFT'));
  assert.equal((await shop()).busy,null);
  const updated = await core.run('inspect',{id});
  assert.deepEqual(updated.changes,['language']);
  await core.run('baseline',updated);
  const lease = await core.run('acquire',{id});
  assert.equal((await core.run('release',lease)).released,true);
});
test('IP 基准不得让定时任务主动访问 IP 服务', async () => {
  const {id} = await core.run('add',{...add,interval:30});
  await core.run('baseline',await core.run('inspect',{id,ip:true}));
  await assert.rejects(core.run('acquire',{id}),err('IP_OPT_IN'));
  db.exec('UPDATE timers SET due=0');
  await core.tick();
  assert.equal(log.at(-1).opts.ip,false);
  const lease = await core.run('acquire',{id,ip:true});
  assert.equal(log.at(-1).opts.ip,true);
  await core.run('release',lease);
});

test('Agent 与其他进程的 DSH 争用、续期、释放及超时恢复',async () => {
  const {id} = await core.run('add',add);
  const lease = await core.run('acquire',{id,minutes:1});
  const other = () => execFileSync(process.execPath,['--input-type=module','-e',
    "import {acquireAccountLock} from './lib/locks.mjs'; const free=await acquireAccountLock(process.argv[1],{wait:false}); console.log(!!free); free?.()",
    id],{cwd:root,encoding:'utf8'}).trim();
  assert.equal(other(),'false');
  await assert.rejects(core.run('renew',{id,token:'wrong'}),err('LEASE'));
  await assert.rejects(core.run('release',{id,token:'wrong'}),err('LEASE'));
  assert.ok((await core.run('renew',{...lease,minutes:30})).expires > lease.expires);
  await assert.rejects(core.run('pause',await shop()),err('BUSY'));
  assert.throws(() => writeAccounts([]),/占用/);
  assert.doesNotMatch(JSON.stringify([await shop(),await core.run('history')]),new RegExp(lease.token));
  await core.run('release',lease);
  assert.equal(other(),'true');
  await core.run('acquire',{id});
  db.exec('UPDATE locks SET expires=0');
  assert.equal(other(),'true');
});

test('核对过程中也独占，核对不符不会取得凭证', async () => {
  const {id} = await core.run('add',add);
  const gate = Promise.withResolvers();
  driver.visit = async () => gate.promise;
  const pending = core.run('acquire',{id});
  await assert.rejects(core.run('check',{id}),err('BUSY'));
  assert.equal(await acquireAccountLock(id,{wait:false}),null);
  gate.resolve({status:'mismatch',environment:{}});
  await assert.rejects(pending,err('IDENTITY'));
  assert.equal((await shop()).busy,null);
  assert.equal((await shop()).status,'mismatch');
});

test('巡检跳过占用和暂停的店铺，重复 tick 不重复操作',async () => {
  const {id} = await core.run('add',{...add,interval:15});
  const done = await acquireAccountLock(id);
  db.exec('UPDATE timers SET due=0');
  await core.tick(); done();
  assert.equal(log.length,0);
  await Promise.all([core.tick(),core.tick()]);
  assert.equal(log.length,1);
  await core.run('pause',await shop());
  assert.equal(db.prepare('SELECT count(*) AS n FROM timers').get().n,0);
});

test('Ego 运行时只操作新建专用空间，成功后另轮收尾，失败保留，手动窗口交还',async () => {
  const calls = [];
  const page = {goto: async url=>calls.push(url),evaluate:async()=>({language:'zh-CN'})};
  const params = {profileId:profile,profileName:'店铺一',space:'test',inspect:true,url:'https://mms.pinduoduo.com/'};
  globalThis.profiles = driver.profiles;
  globalThis.listTaskSpaces = async () => [{name:'test',id:17,profileId:profile}];
  globalThis.useTaskSpace = async space => {
    assert.equal(space,'test');
    return {finish:async opts=>calls.push(opts)};
  };
  globalThis.createTaskSpace = async (space,options) => {
    calls.push([space,options.profileId]);
    return {spaceId:17,page:async()=>page,finish:async opts=>calls.push(opts),handOff:async()=>calls.push('handOff')};
  };
  try {
    await browserProbe(params);
    assert.equal(calls.at(-1),'about:blank');
    await finishProbe('test');
    assert.deepEqual(calls,[['test',profile],'about:blank',{keep:[]}]);
    await browserProbe({...params,human:true});
    assert.equal(calls.at(-1),'handOff');
    page.goto=async()=>{throw Error('connection')};
    await assert.rejects(browserProbe(params),/connection/);
    assert.deepEqual(calls.at(-1),['test',profile]);
    await assert.rejects(browserProbe({...params,profileName:'外部改名'}),/configuration/);
    globalThis.listTaskSpaces = async () => [{name:'test',id:17,profileId:'Default'}];
    await assert.rejects(browserProbe(params),/unexpected task profile/);
  } finally {delete globalThis.listTaskSpaces;delete globalThis.profiles; delete globalThis.createTaskSpace;delete globalThis.useTaskSpace;}
});

test('本地接口拒绝网页、未配对和串用，配对一次有效，重启保持，可撤销',async () => {
  let server = await startService({port:0,driver,schedule:false});
  const post = async (action,args={},via=origin,key='') => {
    const res = await fetch('http://127.0.0.1:'+server.port+'/api',{method:'POST',
      headers:{'content-type':'application/json',Origin:via,Authorization:'Bearer '+key},
      body:JSON.stringify({action,args})});
    return res.json();
  };
  try {
    await assert.rejects(startService({port:0,driver}),/已有/);
    if(process.platform !== 'win32') assert.equal(statSync(endpointFile()).mode & 0o777,0o600);
    const code = (await request('pair')).code.split('.')[1];
    assert.equal((await post('list',{},'https://example.org',endpoint().token)).ok,false);
    assert.equal((await post('list')).ok,false);
    const {key} = (await post('connect',{code})).data;
    assert.equal((await post('connect',{code})).ok,false);
    assert.equal((await post('list',{},origin,key)).ok,true);
    assert.equal((await post('list',{},origin.replace(/b/g,'d'),key)).ok,false);
    assert.equal((await post('acquire',{},origin,key)).ok,false);
    assert.equal((await post('pair',{},origin,key)).ok,false);
    await server.close();
    server = await startService({port:0,driver,schedule:false});
    assert.equal((await post('list',{},origin,key)).ok,true);
    assert.equal((await request('revoke')).revoked,1);
    assert.equal((await post('list',{},origin,key)).ok,false);
  } finally {await server.close();}
});

test('CLI 与 MCP stdio 从独立进程读同一账号，凭证立即对其他客户端生效',async () => {
  const sdk = '../integrations/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/';
  const {Client} = await import(sdk + 'index.js');
  const {StdioClientTransport} = await import(sdk + 'stdio.js');
  const server = await startService({port:0,driver,schedule:false});
  const client = new Client({name:'shop-test',version:'1.0.0'});
  try {
    const call = async (...args) => JSON.parse((await promisify(execFile)(process.execPath,[cli,...args])).stdout);
    const {id} = await call('add','--name',add.name,'--platform',add.platform,'--profile-id',profile);
    await client.connect(new StdioClientTransport({command:process.execPath,args:[cli,'mcp'],
      env:{DSH_SHOP_ACCOUNTS_DIR:process.env.DSH_SHOP_ACCOUNTS_DIR}}));
    const {tools} = await client.listTools();
    assert.equal(tools.length,8);
    const run = async (name,args={}) => {
      const out = await client.callTool({name,arguments:args});
      assert.ok(!out.isError,out.content[0].text);
      return JSON.parse(out.content[0].text);
    };
    assert.equal((await run('shop_list')).accounts[0].id,id);
    const lease = await run('shop_acquire',{id});
    assert.ok((await call('list')).accounts[0].busy);
    await run('shop_release',{id,token:lease.token});
    assert.equal((await call('list')).accounts[0].busy,null);
  } finally {await client.close();await server.close();}
});

test('巡检遇到验证后停止，普通核对结果不能直接批准环境基准',async () => {
  const {id} = await core.run('add',{...add,interval:15});
  driver.visit = async () => ({status:'challenge',environment:{zone:'Asia/Shanghai'}});
  db.exec('UPDATE timers SET due=0');
  await core.tick();
  const row = await shop();
  assert.equal(row.status,'challenge');
  assert.equal(row.interval,0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM timers').get().n,0);
  await assert.rejects(core.run('baseline',row),err('STALE'));
  await assert.rejects(core.run('acquire',{id}),err('IDENTITY'));
});
