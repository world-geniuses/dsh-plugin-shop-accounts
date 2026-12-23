import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
import {atomicWriteJson, dataDir} from '../store.mjs';
import {currentLock, transaction} from '../coordination.mjs';
import {defaultLocations, resolveInstallation, systemLocations, toolVersion} from './browser-discovery.mjs';

const execute = promisify(execFile);
const marker = '__SHELFHUB_EGO__';
const handshake = 'if (![globalThis.profiles, globalThis.createTaskSpace, globalThis.useTaskSpace, globalThis.listTaskSpaces].every(f => typeof f==="function")) throw Error("runtime");';
const probes = {
  test: handshake + 'console.log("' + marker + '"+JSON.stringify(Array.isArray(await listTaskSpaces())))',
  profiles: handshake + 'console.log("' + marker + '"+JSON.stringify((await profiles()).map(({id,name,isDefault})=>({id,name,isDefault:!!isDefault}))))'
};

// Ego Lite can emit its structured success marker on stderr as well as stdout.
// Ignore unrelated messages and never send the streams to the UI.
export function markedResult({stdout='',stderr=''},prefix) {
  const line = (stdout+'\n'+stderr).split(/\r?\n/).find(s=>s.startsWith(prefix));
  if (!line) throw Error('Ego Lite 未返回预期结果');
  return JSON.parse(line.slice(prefix.length));
}

export async function probeCli(cli,mode) {
  const streams = await execute(cli,['nodejs','-e',probes[mode]],{
    windowsHide:true,timeout:10000,maxBuffer:512*1024,encoding:'utf8'
  });
  const value = markedResult(streams,marker);
  if (mode==='test' ? value!==true : !Array.isArray(value)) throw Error('Ego Lite 未响应');
  return value;
}

export function browserManager({dir=dataDir(),system=process.platform,inventory=systemLocations,
  defaults=defaultLocations,probe=probeCli}={}) {
  const settings = join(dir,'.shelfhub','browser.json');
  let last;
  function manualRoot() {
    try {
      const data=JSON.parse(readFileSync(settings,'utf8'));
      if (typeof data.root !== 'string') throw Error('invalid');
      return data.root;
    } catch(e) {
      if(e.code==='ENOENT') return '';
      return null;
    }
  }
  function describe(match, test) {
    const cli = test?.cli || match.tools[0] || '';
    return {system,root:match.root,app:match.app,cli,version:toolVersion(cli,match),
      state:test?.state || match.state, source:match.source, checkedAt:test?.at || null,
      manual:match.source==='manual'};
  }
  async function scan(manual=manualRoot()) {
    let locations, unavailable=false;
    try { locations = await inventory(system); }
    catch { locations=[]; unavailable=true; }
    const match = manual===null ? {state:'invalid',source:'manual',app:'',root:'',tools:[]} :
      resolveInstallation({system, manual, locations,...defaults()});
    if (unavailable && match.state==='stopped') match.state='unavailable';
    const stamp = JSON.stringify([match.app,match.tools,match.state,match.version,match.current,
      locations.filter(l=>l.source==='process').map(l=>l.pid)]);
    if (last?.stamp !== stamp || Date.now()-last.at > 60000) last=undefined;
    return {match,stamp};
  }
  async function inspect() {
    const {match} = await scan();
    return describe(match,last);
  }
  async function connect(mode) {
    const {match,stamp} = await scan();
    // A manually selected installation can still respond when a managed PC
    // disallows process enumeration. Never override a known app mismatch.
    const explicitFallback = match.source==='manual' && match.state==='unavailable';
    if (match.state!=='detected' && !explicitFallback) return {info:describe(match)};
    // Retry only read-only handshakes, never a navigation or a user operation.
    const order = [...new Set([last?.cli,...match.tools].filter(Boolean))].slice(0,3);
    for (const cli of order) {
      try {
        const result = await probe(cli,mode);
        last={stamp,cli,state:'connected',at:Date.now()};
        return {info:describe(match,last),cli,profiles: mode==='profiles' ? result : undefined};
      } catch { /* Never forward terminal output, URLs or account data to the settings page. */ }
    }
    last={stamp,state:'failed',at:Date.now()};
    return {info:describe(match,last)};
  }
  async function select(selection) {
    if (typeof selection !== 'string') return {error:'请通过桌面版选择安装目录。'};
    const {match} = await scan(selection);
    if (selection && (!match.app || !match.tools.length))
      return {error:!match.app ? '未找到 Ego Lite 主程序，原设置已保留。' : '没有找到配套的 ego-browser，原设置已保留。'};
    const saved = transaction(dir,db=>{
      const rows=db.prepare('SELECT account FROM locks').all();
      if (rows.some(({account})=>currentLock(db,account))) return false;
      atomicWriteJson(settings,{root:selection ? match.root : ''});
      return true;
    });
    if (!saved) return {error:'账号任务正在使用浏览器，请在任务结束后切换。'};
    last=undefined;
    return describe(match);
  }
  return {inspect,select,test:async ()=>(await connect('test')).info,session:()=>connect('profiles')};
}
