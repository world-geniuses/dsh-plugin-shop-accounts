import test from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {claim, coordinator, drop} from '../lib/coordination.mjs';
import {installation, resolveInstallation, systemLocations} from '../lib/standalone/browser-discovery.mjs';
import {browserManager, markedResult} from '../lib/standalone/browser.mjs';
import {createEgoDriver} from '../lib/standalone/ego-driver.mjs';

function fixture(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(),'shelfhub-browser-')));
  const db=coordinator(dir);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  return dir;
}
function bin(...parts) {
  const p = join(...parts);
  mkdirSync(dirname(p),{recursive:true});
  writeFileSync(p,'fixture',{mode:0o755});
  return realpathSync.native(p);
}
function windows(dir,name='自定义 路径') {
  const root=join(dir,name,'ego lite','Application');
  const app=bin(root,'ego.exe'), cli=bin(root,'0.6.4.9','ego-browser.exe');
  return {root,app,cli};
}
const live = (path,pid=123) => ({source:'process',path,pid});
const noDefaults=()=>({});

test('安装优先级为运行中的程序、配置、注册表、常见路径，停止时不调用 CLI',async t=>{
  const dir=fixture(t), a=windows(dir), b=windows(dir,'用户目录');
  let inventory=[{path:dirname(a.root),source:'registry'}],calls=0;
  const manager=browserManager({dir,system:'win32',inventory:async()=>inventory,
    defaults:()=>({defaults:[b.app],links:[b.cli]}),probe:async()=>{calls++;return true;}});
  const first=await manager.test();
  assert.equal(first.state,'stopped');
  assert.equal(first.source,'registry');
  assert.equal(first.cli,a.cli);
  assert.equal(calls,0);
  assert.equal(resolveInstallation({system:'win32',locations:inventory,overrides:[b.app]}).app,b.app);
  inventory.push(live(b.app));
  assert.equal((await manager.inspect()).app,b.app);
  assert.equal(calls,0);
  assert.equal((await manager.test()).state,'connected');
  assert.equal(calls,1);
  inventory=[live(b.app,456)];
  assert.equal((await manager.inspect()).state,'detected');
  inventory=[];
  assert.equal((await manager.inspect()).source,'standard');
});
test('手动指定只保存安装目录，重启后可用，选错、搬移或运行不同安装时不会静默改用别的程序',async t=>{
  const dir=fixture(t),a=windows(dir),b=windows(dir,'另一份');
  let inventory=[live(b.app)],calls=0;
  const options={dir,system:'win32',inventory:async()=>inventory,defaults:noDefaults,probe:async()=>{calls++;return true;}};
  const manager=browserManager(options);
  assert.equal((await manager.select(a.app)).state,'different');
  assert.equal((await manager.test()).state,'different');
  assert.equal(calls,0);
  const file=join(dir,'.shelfhub','browser.json');
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{root:a.root});
  assert.match((await manager.select(bin(a.root,'unrelated.exe'))).error,/主程序/);
  assert.match((await manager.select(bin(dir,'incomplete','ego.exe'))).error,/配套/);
  assert.equal((await browserManager(options).inspect()).app,a.app);
  inventory=[live(a.app)];
  assert.equal((await manager.test()).state,'connected');
  assert.equal((await manager.select(dirname(a.root))).root,a.root);
  rmSync(a.root,{recursive:true});
  inventory=[live(b.app)];
  assert.equal((await manager.test()).state,'missing');
  assert.equal(calls,1);
  assert.equal((await manager.select('')).app,b.app);
  assert.equal((await browserManager(options).inspect()).manual,false);
});
test('升级按数值查找版本，优先匹配进程版本，切换时有锁则保留设置',async t=>{
  const dir=fixture(t), a=windows(dir);
  let version='';
  const manager=browserManager({dir,system:'win32',defaults:noDefaults,inventory:async()=>[{...live(a.app),version}]});
  assert.equal((await manager.select(a.root)).version,'0.6.4.9');
  const next=bin(a.root,'0.6.4.10','Helpers','ego-browser.exe');
  assert.equal((await manager.inspect()).cli,next);
  version='0.6.4.9';
  assert.equal((await manager.inspect()).cli,a.cli);
  assert.ok(claim(dir,'test','owner','test'));
  assert.match((await manager.select('')).error,/任务/);
  assert.equal((await manager.inspect()).manual,true);
  drop(dir,'test','owner');
  assert.equal((await manager.select('')).manual,false);
});
test('连接探测和账号操作使用同一配套 CLI，仅对只读调用按顺序重试',async t=>{
  const dir=fixture(t),a=windows(dir);
  const newer=bin(a.root,'0.6.4.10','ego-browser.exe');
  const calls=[];
  const browser=browserManager({dir,system:'win32',defaults:noDefaults,inventory:async()=>[live(a.app)],
    probe:async (cli,mode)=>{
      calls.push([cli,mode]);
      if(cli===newer) throw Error('incompatible');
      return mode==='test'?true:[{id:'Profile 1'}];
    }});
  const info=await browser.test();
  assert.equal(info.cli,a.cli);
  assert.equal(info.version,'0.6.4.9');
  const session=await createEgoDriver(browser).session();
  assert.deepEqual(await session.profiles(),[{id:'Profile 1'}]);
  assert.deepEqual(calls,[[newer,'test'],[a.cli,'test'],[a.cli,'profiles']]);
  const failed=browserManager({dir,system:'win32',defaults:noDefaults,inventory:async()=>[live(a.app)],
    probe:async()=>{throw Error('private output');}});
  const result=await failed.test();
  assert.equal(result.state,'failed');
  assert.doesNotMatch(JSON.stringify(result),/private output/);
});
test('macOS 支持 .app、改名安装包和进程路径，尊重 Current 并拒绝包外命令行',
  {skip:process.platform==='win32'},async t=>{
    const dir=fixture(t),root=join(dir,'我的浏览器.app');
    const app=bin(root,'Contents','MacOS','ego lite');
    const versions=join(root,'Contents','Frameworks','ego Framework.framework','Versions');
    const old=bin(versions,'0.6.5.32','Helpers','ego-browser');
    const next=bin(versions,'0.6.5.39','Helpers','ego-browser');
    const current=join(versions,'Current');
    symlinkSync('0.6.5.32',current);
    const manager=browserManager({dir,system:'darwin',inventory:async()=>[live(app)],defaults:()=>({links:[next]})});
    assert.equal((await manager.inspect()).cli,old);
    assert.equal((await manager.select(root)).app,app);
    rmSync(current);
    symlinkSync('0.6.5.39',current);
    assert.equal((await manager.inspect()).cli,next);
    rmSync(versions,{recursive:true});
    const external=bin(dir,'other','ego-browser');
    const link=join(root,'Contents','MacOS','ego-browser');
    symlinkSync(external,link);
    assert.deepEqual(installation(root,'darwin',[external]).tools,[]);
    assert.equal((await manager.inspect()).state,'incomplete');
  });
test('路径失效或配置损坏不会执行外部工具，无法探测进程时仍可辨认安装目录',async t=>{
  const dir=fixture(t),a=windows(dir);
  const manager=browserManager({dir,system:'win32',defaults:()=>({defaults:[a.root]}),
    inventory:async()=>{throw Error('system denied');},probe:async()=>true});
  assert.equal((await manager.inspect()).state,'unavailable');
  writeFileSync(join(dir,'.shelfhub','browser.json'),'not-json');
  assert.equal((await manager.test()).state,'invalid');
  assert.equal((await manager.select('')).state,'unavailable');
  assert.equal((await manager.select(a.app)).manual,true);
  assert.equal((await manager.test()).state,'connected');
  assert.match((await manager.select('../ego.exe')).error,/主程序/);
  assert.match((await manager.select(undefined)).error,/桌面版/);
});
test('Ego 只读结果可以出现在 stdout 或 stderr，其他输出不能当成成功',()=>{
  const prefix='__RESULT__';
  assert.deepEqual(markedResult({stdout:'ok\n__RESULT__[1]\n'},prefix),[1]);
  assert.equal(markedResult({stdout:'log',stderr:'notice\r\n__RESULT__true\r\n'},prefix),true);
  assert.throws(()=>markedResult({stderr:'unrelated'},prefix),/未返回/);
});
// Only exercise a disposable registry entry on the Windows runner. No real installation required.
test('Windows 从临时注册表项识别带空格的非默认安装位置',
  {skip:process.platform!=='win32'||process.env.GITHUB_ACTIONS!=='true'},async t=>{
    const dir=fixture(t), a=windows(dir);
    const key='HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ShelfHubTest-'+randomUUID();
    const reg=(...args)=>execFileSync('reg.exe',args,{windowsHide:true,stdio:'ignore'});
    reg('add',key,'/v','DisplayName','/d','Ego Lite','/f');
    t.after(()=>reg('delete',key,'/f'));
    reg('add',key,'/v','InstallLocation','/d',a.root,'/f');
    const rows=await systemLocations('win32');
    assert.ok(rows.some(r=>r.source==='registry' && r.path===a.root));
    const match=resolveInstallation({system:'win32',locations:rows.filter(r=>r.path===a.root)});
    assert.equal(match.state,'stopped');
    assert.equal(match.source,'registry');
    assert.equal(match.tools[0],a.cli);
  });
test('Windows 按实际运行的程序路径识别非默认目录，无需注册表',
  {skip:process.platform!=='win32'||process.env.GITHUB_ACTIONS!=='true'},async t=>{
    const dir=fixture(t), a=windows(dir);
    // A local Node fixture only. No browser, credentials or network access.
    copyFileSync(process.execPath,a.app);
    const child=spawn(a.app,['-e','process.stdout.write("ready");setTimeout(()=>{},30000)'],
      {windowsHide:true,stdio:['ignore','pipe','ignore']});
    const closed=once(child,'close');
    try {
      const ready=await Promise.race([once(child.stdout,'data'),closed.then(()=>null)]);
      assert.ok(ready);
      const rows=await systemLocations('win32');
      const hit=rows.find(r=>r.source==='process' && r.pid===child.pid);
      assert.equal(hit?.path.toLowerCase(),a.app.toLowerCase());
      assert.equal(resolveInstallation({system:'win32',locations:[hit]}).state,'detected');
    } finally {
      child.kill();
      await closed;
    }
  });
