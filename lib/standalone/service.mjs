import { randomBytes, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dataDir } from '../store.mjs';
import { coordinator, transaction } from '../coordination.mjs';
import { createCore, AccountError } from './core.mjs';
import { browserManager } from './browser.mjs';
import { createEgoDriver } from './ego-driver.mjs';
import { endpointFile } from './client.mjs';

const digest = str => createHash('sha256').update(str).digest('hex');
const random = () => randomBytes(32).toString('hex');
const extension = /^chrome-extension:\/\/[a-p]{32}$/;
export const dashboardActions = new Set(['browser-status','browser-test','list','history','profiles','add','update','check','inspect','baseline','confirm','open','login','pause','resume']);
const host = '127.0.0.1';
function deny() { throw new AccountError('DENIED','无权访问，配对码失效或连接已撤销'); }
async function body(req) {
  let size = 0, parts = [];
  for await (const part of req) {
    size += part.length;
    if (size > 16384) throw new AccountError('SIZE','请求内容过大');
    parts.push(part);
  }
  let obj;
  try { obj = JSON.parse(Buffer.concat(parts).toString()); } catch {}
  if (!obj || typeof obj.action !== 'string' || (obj.args && typeof obj.args !== 'object'))
    throw new AccountError('REQUEST','请求格式错误');
  return obj;
}
function checkExisting(file) {
  if (!existsSync(file)) return;
  let info;
  try { info = JSON.parse(readFileSync(file,'utf8')); } catch {return;}
  if (!(Number.isInteger(info.pid) && info.pid > 0)) return;
  try { process.kill(info.pid,0); } catch (e) { if (e.code === 'ESRCH') return; }
  throw Error('当前目录已有本地服务，请使用 pair 获取配对码');
}

export async function startService({port = 17831, driver, schedule = true, browser = browserManager()} = {}) {
  const root = dataDir(), core = createCore({driver:driver ?? createEgoDriver(browser)}), db = coordinator(root);
  const file = endpointFile(root), token = random();
  db.exec('CREATE TABLE IF NOT EXISTS pairings(origin TEXT, digest TEXT PRIMARY KEY, expires INTEGER)');
  let pairing;
  function code() {
    pairing = {value: randomBytes(16).toString('hex'), until: Date.now() + 300000};
    return {code: port + '.' + pairing.value, expires: pairing.until};
  }
  function pair(origin, value) {
    if (!extension.test(origin) || !pairing || value !== pairing.value || pairing.until <= Date.now()) deny();
    pairing = null;
    const key = random();
    db.prepare('DELETE FROM pairings WHERE origin=? OR expires<=?').run(origin, Date.now());
    db.prepare('INSERT INTO pairings VALUES(?,?,?)').run(origin, digest(key), Date.now() + 30*86400000);
    return {key};
  }
  const server = createServer(async (req,res) => {
    const origin = req.headers.origin || '';
    const send = (status, obj) => {
      res.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store',
        'x-content-type-options':'nosniff'});
      res.end(JSON.stringify(obj));
    };
    try {
      if (req.headers.host !== host + ':' + port || req.url !== '/api' || (origin && !extension.test(origin))) deny();
      if (origin) {
        res.setHeader('access-control-allow-origin',origin);
        res.setHeader('vary','Origin');
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {'access-control-allow-methods':'POST','access-control-allow-headers':'authorization,content-type'});
          return res.end();
        }
      }
      if (req.method !== 'POST' || !/^application\/json\b/i.test(req.headers['content-type'] || '')) deny();
      const {action, args} = await body(req);
      if (action === 'connect') return send(200,{ok:true,data:pair(origin,args?.code)});
      const auth = req.headers.authorization || '';
      if (origin) {
        if (!dashboardActions.has(action) || !/^Bearer [a-f0-9]{64}$/.test(auth) ||
          !db.prepare('SELECT 1 FROM pairings WHERE origin=? AND digest=? AND expires>?')
            .get(origin,digest(auth.slice(7)),Date.now())) deny();
      } else if (auth !== 'Bearer ' + token) deny();
      let data;
      if (dataDir() !== root) throw new AccountError('MOVED','数据目录已变更，请重启服务');
      if (action === 'browser-status') data = await browser.inspect();
      else if (action === 'browser-test') data = await browser.test();
      else if (action === 'browser-select' && !origin) data = await browser.select(args?.selection);
      else if (action === 'pair') data = code();
      else if (action === 'revoke') {
        pairing = null;
        data = {revoked: db.prepare('DELETE FROM pairings').run().changes};
      } else data = await core.run(action, args || {});
      send(200,{ok:true,data});
    } catch (error) {
      const known = error instanceof AccountError;
      send(known ? (error.code === 'DENIED' ? 403 : 400) : 500,
        {ok:false, code:known ? error.code : 'ERROR',error: known ? error.message : '本地服务异常，请检查数据目录'});
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 5000;
  checkExisting(file);
  await new Promise((resolve,reject) => {
    server.once('error', reject);
    server.listen(port,host,resolve);
  });
  port = server.address().port;
  try {
    transaction(root, () => {
      checkExisting(file);
      const tmp = file + '.' + random();
      writeFileSync(tmp, JSON.stringify({pid:process.pid,port,token}), {mode:0o600,flag:'wx'});
      renameSync(tmp,file);
    });
  } catch (e) { server.close(); throw e; }
  const interval = schedule && setInterval(() => core.tick().catch(() => {
    console.error('本轮巡检未完成，请检查账号档案');
  }),30000);
  return {port, code, async close() {
    if (interval) clearInterval(interval);
    await new Promise(resolve => server.close(resolve));
    try {
      if (JSON.parse(readFileSync(file,'utf8')).token === token) unlinkSync(file);
    } catch {}
  }};
}
