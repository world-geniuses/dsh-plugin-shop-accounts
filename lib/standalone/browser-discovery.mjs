import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import {egoAppCandidates,egoCliCandidates} from '../platform/index.mjs';
import {readConfig} from '../store.mjs';

const run = promisify(execFile);
const versionName = /^\d+(?:\.\d+){1,5}$/;
const versionOrder = (a,b) => b.localeCompare(a,'en',{numeric:true});
const win = 'win32';
const mac = 'darwin';

// Only installation metadata. Do not read process arguments, profiles or credentials.
const winInventory = String.raw`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'SilentlyContinue'
$apps = @()
foreach ($proc in @(Get-Process -Name 'ego','ego lite')) {
  if ($proc.Path) { $apps += [pscustomobject]@{path=$proc.Path; source='process'; pid=$proc.Id; version=$proc.MainModule.FileVersionInfo.ProductVersion} }
}
if (!$apps.Count) {
  foreach ($hive in @([Microsoft.Win32.Registry]::CurrentUser,[Microsoft.Win32.Registry]::LocalMachine)) {
    foreach ($prefix in @('SOFTWARE','SOFTWARE\WOW6432Node')) {
      $base = "$prefix\Microsoft\Windows\CurrentVersion"
      foreach ($app in @('ego.exe','ego lite.exe')) {
        $key = $hive.OpenSubKey("$base\App Paths\$app")
        if (!$key) {continue}
        try {
          $path = $key.GetValue('')
          if ($path) { $apps += [pscustomobject]@{path=$path; source='registry'} }
        } finally { $key.Dispose() }
      }
      $uninstall = $hive.OpenSubKey("$base\Uninstall")
      if (!$uninstall) {continue}
      try {
        foreach ($name in $uninstall.GetSubKeyNames()) {
          $key = $uninstall.OpenSubKey($name)
          if (!$key) {continue}
          try {
            if ($key.GetValue('DisplayName','') -notmatch '^ego[\s-]*lite(\s|$)') {continue}
            foreach ($field in @('InstallLocation','DisplayIcon')) {
              $path = $key.GetValue($field)
              if ($path) {
                $apps += [pscustomobject]@{path=$path; source='registry'; version=$key.GetValue('DisplayVersion','')}
              }
            }
          } finally { $key.Dispose() }
        }
      } finally { $uninstall.Dispose() }
    }
  }
}
ConvertTo-Json -InputObject @($apps | Sort-Object pid | Sort-Object path,source -Unique) -Compress
`;

export async function systemLocations(system = process.platform) {
  const opts = {windowsHide:true,encoding:'utf8',timeout:5500,maxBuffer:1024*1024};
  if (system === win) {
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const {stdout} = await run(ps,['-NoLogo','-NoProfile','-NonInteractive','-Command',winInventory],{...opts,timeout:15000});
    const raw = JSON.parse(stdout.trim() || '[]');
    return [raw].flat().filter(x => typeof x?.path==='string' && ['registry','process'].includes(x.source))
      .map(x => ({...x,path:x.path.trim().replace(/,\s*-?\d+$/,'').replace(/^"|"$/g,'')}));
  }
  if (system !== mac) return [];
  const {stdout} = await run('/bin/ps',['-ax','-o','pid=,comm='],opts);
  const rows = stdout.split('\n').map(s=>s.trim().match(/^(\d+)\s+(.+\.app\/Contents\/MacOS\/ego(?: lite)?)$/i))
    .filter(Boolean).map(parts => ({pid:Number(parts[1]),path:parts[2],source:'process'}));
  if (!rows.length) {
    const hits = await run('/usr/bin/mdfind',['kMDItemCFBundleIdentifier == "com.citrolabs.ego.lite"'],opts).catch(()=>null);
    for (const p of hits?.stdout.split('\n') || []) {
      if (/\.app$/i.test(p) && !p.startsWith('/Volumes/')) rows.push({path:p,source:'spotlight'});
    }
  }
  return rows;
}

function real(p) {
  try { return fs.realpathSync.native(p); } catch { return ''; }
}
function file(p) {
  try {
    if (!fs.statSync(p).isFile()) return '';
    fs.accessSync(p,fs.constants.X_OK);
    return real(p);
  } catch { return ''; }
}
function entries(dir) {
  try { return fs.readdirSync(dir,{withFileTypes:true}).filter(x=>x.isDirectory()).map(x=>x.name); }
  catch { return []; }
}
function key(p,system) {return system===win ? p.toLowerCase() : p;}
function within(dir,p,system) {
  return key(p,system).startsWith(key(dir + path.sep,system));
}
function unique(paths,system) {
  return [...new Map(paths.filter(Boolean).map(p => [key(p,system),p])).values()];
}

// Keep the application directory stable across browser updates. Follow Current/active_version_dir
// first and re-evaluate version folders on each scan, including after a failed connection.
export function installation(input,system=process.platform,links=[]) {
  if (typeof input !== 'string' || !path.isAbsolute(input) || /[\0\r\n]/.test(input)) return null;
  const p = real(input);
  if (!p) return null;
  let root, app, candidates = [], current = '';
  const isMac = system===mac;
  if (isMac) {
    root = p.match(/^(.*\.app)(?:[\\/]Contents[\\/].*)?$/i)?.[1] || path.join(p,'ego lite.app');
    root = real(root);
    if (!root) return null;
    app = ['ego lite','ego'].map(n=>file(path.join(root,'Contents','MacOS',n))).find(Boolean);
    if (!app || !within(root,app,system)) return null;
    const versions = path.join(root,'Contents','Frameworks','ego Framework.framework','Versions');
    current = path.basename(real(path.join(versions,'Current')));
    const names = ['Current',...entries(versions).filter(v=>versionName.test(v)).sort(versionOrder)];
    candidates = names.map(v => path.join(versions,v,'Helpers','ego-browser'));
    candidates.push(path.join(root,'Contents','Helpers','ego-browser'),path.join(root,'Contents','MacOS','ego-browser'));
  } else if (system===win) {
    let directory;
    try { directory = fs.statSync(p).isDirectory(); } catch { return null; }
    if (!directory && !/^(?:ego(?: lite)?|ego-browser)\.exe$/i.test(path.basename(p))) return null;
    let home = directory ? p : path.dirname(p);
    if (!directory && path.basename(home).toLowerCase()==='helpers') home=path.dirname(home);
    if (versionName.test(path.basename(home))) home = path.dirname(home);
    const roots = [home,path.join(home,'Application'),path.join(home,'ego lite','Application')];
    for (const dir of roots) {
      app = ['ego.exe','ego lite.exe'].map(n=>file(path.join(dir,n))).find(Boolean);
      if (app) { root = real(dir); break; }
    }
    if (!root || !app || !within(root,app,system)) return null;
    const versions = entries(root).filter(v=>versionName.test(v)).sort(versionOrder);
    candidates = [path.join(root,'ego-browser.exe'),path.join(root,'Helpers','ego-browser.exe')];
    for (const version of versions) {
      candidates.push(path.join(root,version,'ego-browser.exe'),path.join(root,version,'Helpers','ego-browser.exe'));
    }
  } else return null;
  const allowed = isMac ? 'ego-browser' : 'ego-browser.exe';
  const order = isMac && current ? [candidates[0],...links,...candidates.slice(1)] : [...links,...candidates];
  const tools = unique(order.map(file).filter(c => c && within(root,c,system) &&
    key(path.basename(c),system)===allowed),system);
  return {app,root,tools,current:versionName.test(current) ? current : ''};
}

export function defaultLocations() {
  const cfg = readConfig();
  const app = [cfg.egoliteApp,process.env.EGOLITE_APP].filter(Boolean);
  const cli = [cfg.egoliteCli,process.env.EGOLITE_CLI,process.env.PDD_EGOLITE_CLI].filter(Boolean);
  const common = egoCliCandidates();
  return {overrides:[...app,...cli], defaults:[...egoAppCandidates(),...common],
    links:[...cli,...common.filter(p=>/active_version_dir|\/\.local\/bin\//.test(p))]};
}
export function toolVersion(tool, install) {
  return (tool || '').split(path.sep).reverse().find(s=>versionName.test(s)) || install.current || install.version || '';
}

export function resolveInstallation({system=process.platform, locations=[], manual='', overrides=[], defaults=[], links=[]}) {
  const live = locations.filter(l => l.source==='process');
  const rows = manual ? [{path:manual,source:'manual'}] : [
    ...live,...overrides.map(p=>({path:p,source:'configured'})),
    ...locations.filter(l=>l.source!=='process'),...defaults.map(p=>({path:p,source:'standard'}))
  ];
  const running = new Set(live.map(x=>key(real(x.path),system)).filter(Boolean));
  let partial;
  for (const row of rows) {
    const hit = installation(row.path,system,links);
    if (!hit) continue;
    const processInfo = live.find(x => key(real(x.path),system)===key(hit.app,system));
    const version = processInfo?.version || row.version || '';
    if (versionName.test(version)) {
      hit.version = version;
      // Prefer the live application's version when there are stale update directories.
      if (system===win && processInfo?.version) hit.tools.sort((a,b) =>
        Number(b.split(path.sep).includes(version))-Number(a.split(path.sep).includes(version)));
    }
    const active = running.has(key(hit.app,system));
    const state = !hit.tools.length ? 'incomplete' : active ? 'detected' : running.size ? 'different' : 'stopped';
    const match = {...hit,source:row.source,state};
    if (active && hit.tools.length) return match;
    if (!partial || (active && !partial.active)) partial = {...match,active};
    if (!running.size && hit.tools.length) return match;
  }
  return partial || {root:manual,app:'',tools:[],source:manual?'manual':'',state:'missing'};
}
