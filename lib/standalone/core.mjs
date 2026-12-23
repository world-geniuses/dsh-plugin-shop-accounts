import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { accountsPath, dataDir, newAccountId, profileDirFor, validAccountId, writeAccounts } from '../store.mjs';
import { claim, coordinator, currentLock, drop, profileLock, transaction } from '../coordination.mjs';
import { automatic, conflicts, loginScope, platforms, platformEntry, siteUrl } from './sites.mjs';
import { createEgoDriver } from './ego-driver.mjs';

export class AccountError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
function requireThat(ok, code, message) {
  if (!ok) throw new AccountError(code, message);
}
const hash = obj => createHash('sha256').update(JSON.stringify(obj)).digest('hex');
const version = row => hash(row).slice(0, 24);
const iso = () => new Date().toISOString();
function readRows() {
  const path = accountsPath();
  if (!existsSync(path)) return [];
  try {
    const {accounts} = JSON.parse(readFileSync(path, 'utf8'));
    if (Array.isArray(accounts) && accounts.every(a => a && validAccountId(a.id) && typeof a.platform === 'string')
      && new Set(accounts.map(a => a.id)).size === accounts.length) return accounts;
  } catch {}
  throw new AccountError('BAD_DATA', '账号档案损坏或有重复 ID，请先修复原文件，未写入任何账号');
}
function lookup(rows, id) {
  const found = rows.find(a => a.id === id);
  requireThat(found, 'NOT_FOUND', '找不到该账号，请用列表里的完整 ID');
  return found;
}
function matches(row, expected) {
  requireThat(version(row) === expected, 'CONFLICT', '档案已更改，请刷新后重新核对');
}
function integer(n, min, max) {
  requireThat(Number.isInteger(n) && n >= min && n <= max, 'INVALID', '请输入 ' + min + ' 至 ' + max + ' 的整数');
  return n;
}
function profileFor(profiles, rows, row, profileId, expectedName) {
  const hits = profiles.filter(p => p.id === profileId);
  requireThat(hits.length === 1 && profileId && !hits[0].isDefault && profileId !== 'Default' &&
    (!expectedName || expectedName === hits[0].name), 'PROFILE', '浏览器配置缺失、改名或为默认配置，请重新核对绑定');
  const others=rows.filter(r=>r.id!==row.id && r.egoProfile===profileId);
  requireThat(!others.some(r=>conflicts(row,r)), 'SHARED', '此配置已绑定同平台或同一登录体系的账号，请换一个 Profile');
  requireThat(others.every(r=>r.egoProfileName===hits[0].name), 'PROFILE', '共享配置的名称不一致，请先核对原绑定');
  return hits[0];
}
function summary(row, db, rows) {
  const {id, platform, name, accountType = 'seller', egoProfile, egoProfileName, shelfhub: s = {}} = row;
  const lock = profileLock(db, rows, id);
  const related = rows.filter(a=>egoProfile && a.egoProfile===egoProfile && a.id!==id);
  const manual=!automatic(row);
  return {id, platform, name, accountType, profileId: egoProfile || '', profileName: egoProfileName || '',
    scope:loginScope(row), group:s.group || '', manual, shared:related.length,
    ...(platform==='custom' ? {siteName:s.siteName,siteUrl:siteUrl(s.siteUrl)} : {}),
    confirmable:manual && s.openedAt && Date.now()-s.openedAt<600000 || false,
    version: version(row), managed: Boolean(s.exclusive), paused: Boolean(s.paused),
    interval: s.interval || 0, status: s.status || 'unknown', checkedAt: s.checkedAt || null,
    baseline: Boolean(s.baseline), ipPending: !!s.ipPending, changes: s.changes || [], sampledAt: s.sampledAt || null,
    busy: lock ? {purpose: lock.purpose, started: lock.started, expires: lock.expires} : null};
}
function idle(db, rows, id, profile) {
  requireThat(!profileLock(db,rows,id,profile), 'BUSY', '此 Profile 正由另一项任务使用，请稍后再试');
}
function label(value,limit) {
  const s=String(value ?? '').trim().normalize('NFC');
  requireThat(s.length<=limit && !/[\x00-\x1f\x7f]/.test(s),'NAME','分组或网站名称不符合要求');
  return s;
}
function diff(baseline, sample) {
  return Object.keys(baseline || {}).filter(k => (k !== 'ip' || k in sample) && baseline[k] !== sample[k]);
}

export function createCore({driver = createEgoDriver()} = {}) {
  const root = dataDir();
  const db = coordinator(root);
  const atomic = f => transaction(root, f);
  const getProfiles = async (current = driver) => {
    const profiles = await current.profiles();
    requireThat(Array.isArray(profiles), 'OFFLINE', '无法读取 Ego Lite 用户配置，请先启动浏览器');
    return profiles.map(p => ({id: String(p.id), name: String(p.name), isDefault: !!p.isDefault}));
  };
  function record(id, action, result) {
    db.prepare('INSERT INTO events(at,account,action,result) VALUES(?,?,?,?)').run(Date.now(), id, action, result);
    db.prepare('DELETE FROM events WHERE seq <= (SELECT max(seq)-2000 FROM events)').run();
  }
  function plan(row) {
    const {interval, paused} = row.shelfhub;
    if (!interval || paused) db.prepare('DELETE FROM timers WHERE account=?').run(row.id);
    else db.prepare('INSERT OR REPLACE INTO timers VALUES(?,?)').run(row.id, Date.now() + interval * 60000);
  }
  function save(rows, row) {
    requireThat(root === dataDir(), 'MOVED', '数据目录已变更，请重启服务');
    row.updatedAt = iso();
    writeAccounts(rows);
    return summary(row, db, rows);
  }
  async function configure(action, args) {
    const profiles = await getProfiles();
    return atomic(() => {
      const rows = readRows();
      const adding = action === 'add';
      const row = adding ? {platform: args.platform, accountType: args.accountType || platformEntry(args.platform)?.types[0]} : lookup(rows, args.id);
      const type = row.accountType || 'seller';
      requireThat(platformEntry(row.platform)?.types.includes(type), 'PLATFORM', '不支持该平台或账号类型');
      if (!adding) { idle(db, rows, row.id); matches(row, args.version); }
      const group=label(args.group ?? row.shelfhub?.group,32);
      const custom=row.platform==='custom';
      const site=custom ? {siteName:label(args.siteName ?? row.shelfhub?.siteName,40),
        siteUrl:siteUrl(args.siteUrl ?? row.shelfhub?.siteUrl)} : {};
      requireThat(!custom || site.siteName && site.siteUrl, 'SITE','请填写网站名称和 HTTPS 地址，勿包含端口、参数、账号或密码');
      const candidate={...row,shelfhub:site};
      const name = String(args.name ?? row.name ?? '').normalize('NFC').trim();
      requireThat(name && name.length <= 80 && !/[\x00-\x1f]/.test(name), 'NAME', '请填写后台显示的完整名称');
      requireThat(!rows.some(r => r.id !== row.id && r.platform === row.platform && (!custom || loginScope(r)===loginScope(candidate)) &&
        (r.accountType || 'seller') === type && String(r.name).trim().normalize('NFC') === name),
        'DUPLICATE', '同平台已有同名账号');
      if (!adding && !row.shelfhub?.exclusive) {
        requireThat(args.profileId, 'PROFILE', '必须明确选择待绑定的浏览器配置');
      }
      const profile = profileFor(profiles, rows, candidate, args.profileId ?? row.egoProfile);
      idle(db,rows,row.id,profile.id);
      const interval = integer(args.interval ?? row.shelfhub?.interval ?? 0, 0, 1440);
      requireThat(automatic(row) || interval===0,'MANUAL','该平台仅支持手动核对，不能设置自动巡检');
      requireThat(interval === 0 || interval >= 15, 'INTERVAL', '定时巡检间隔最短 15 分钟，填 0 可关闭');
      if (adding) {
        const id = newAccountId(row.platform);
        Object.assign(row, {id, createdAt: iso(), profileDir: profileDirFor(id), url: '', note: '', loginName: '', port: 0});
        rows.push(row);
      }
      const rebind = !row.shelfhub?.exclusive || row.egoProfile !== profile.id ||
        row.egoProfileName !== profile.name || row.name !== name ||
        (custom && row.shelfhub.siteUrl!==site.siteUrl);
      if (rebind) Object.assign(row, {shelfhub: {exclusive: true, paused: !!row.shelfhub?.paused}, egoSpace: '', egoSpaceId: '', pendingLogin: true,
        lastCheck: null, lastLoginAt: null, lastCheckAt: null});
      Object.assign(row, {name, egoProfile: profile.id, egoProfileName: profile.name,
        egoSharedProfile: rows.some(r=>r.id!==row.id && r.egoProfile===profile.id), loginMode: 'qrcode', schedEnabled: false});
      Object.assign(row.shelfhub,{interval,group},site);
      plan(row);
      return save(rows, row);
    });
  }
  function modify(action, args) {
    return atomic(() => {
      const rows = readRows(), row = lookup(rows, args.id), s = row.shelfhub;
      requireThat(s?.exclusive, 'UNBOUND', '请先核对并绑定浏览器配置');
      idle(db, rows, row.id);
      matches(row, args.version);
      if (action === 'confirm') {
        requireThat(!automatic(row) && !s.paused && s.openedAt && Date.now()-s.openedAt<600000,
          'STALE','请先打开该账号并在 10 分钟内人工核对');
        s.status='confirmed';
        s.checkedAt=iso();
        delete s.openedAt;
      } else if (action === 'baseline') {
        requireThat(s.sample && s.manualSample && Date.now() - Date.parse(s.sampledAt) < 10 * 60000,
          'STALE', '请先检测环境并在 10 分钟内确认');
        s.baseline = s.sample;
        s.manualSample = false;
        s.changes = [];
      } else {
        s.paused = action === 'pause';
        plan(row);
      }
      return save(rows, row);
    });
  }

  function adjust(action, args) {
    return atomic(() => {
      const lock = currentLock(db, args.id);
      requireThat(lock?.expires && lock.owner === args.token, 'LEASE', '占用凭证不匹配或已过期');
      if (action === 'release') return {released: drop(root, args.id, args.token)};
      const expires = Date.now() + integer(args.minutes ?? 15, 1, 60) * 60000;
      db.prepare('UPDATE locks SET expires=? WHERE account=? AND owner=?').run(expires, args.id, args.token);
      return {expires};
    });
  }
  async function operate(action, args) {
    const id = args.id;
    const token = randomUUID();
    const reserve = action === 'acquire';
    const duration = reserve ? integer(args.minutes ?? 15, 1, 60) * 60000 : 0;
    const row = atomic(() => {
      const rows = readRows(), r = lookup(rows, id);
      requireThat(r.shelfhub?.exclusive && !r.shelfhub.paused, 'INACTIVE', '请先绑定并启用该账号');
      if (args.version) matches(r, args.version);
      requireThat(automatic(r) || ['open','login','inspect'].includes(action), 'MANUAL','该账号仅支持人工核对，不能自动验证身份或分配任务');
      requireThat(claim(root,id,token,reserve ? 'Agent 任务' : '浏览器操作',null,()=>rows),'BUSY','此 Profile 正在使用中');
      return r;
    });
    let held = false;
    try {
      const active = driver.session ? await driver.session() : driver;
      const profiles = await getProfiles(active);
      profileFor(profiles, readRows(), row, row.egoProfile, row.egoProfileName);
      const s = row.shelfhub;
      const ip = action === 'inspect' && args.ip === true;
      requireThat(!reserve || !s.baseline?.ip || args.ip === true, 'IP_OPT_IN', '基准包含公网 IP，请显式允许本次 IP 核对');
      const result = await active.visit(row, action, {ip: ip || (reserve && !!s.baseline?.ip)});
      if (['login','open'].includes(action)) {
        if (action === 'login' || !automatic(row)) atomic(() => {
          const rows = readRows(), current = lookup(rows,id);
          matches(current,version(row));
          if (!automatic(row)) current.shelfhub.openedAt=Date.now();
          current.shelfhub.status = 'unknown';
          current.shelfhub.checkedAt = null;
          current.pendingLogin = true;
          plan(current);
          save(rows,current);
        });
        return {id, handedOff: true};
      }
      const checked = atomic(() => {
        const rows = readRows(), current = lookup(rows, id);
        matches(current, version(row));
        const state = current.shelfhub;
        if (result.environment) {
          if (state.baseline?.ip && !result.environment.ip && action !== 'inspect') {
            state.ipPending = true;
          } else state.ipPending = false;
          state.sample = result.environment;
          state.manualSample = action === 'inspect';
          state.sampledAt = iso();
          state.changes = diff(state.baseline, state.sample);
        }
        if (action !== 'inspect') {
          state.status = result.status || 'unknown';
          state.checkedAt = iso();
          current.pendingLogin = state.status !== 'verified';
          if (!current.pendingLogin) current.lastLoginAt = state.checkedAt;
          if (state.status === 'challenge') {
            state.interval = 0;
          }
          plan(current);
        }
        const record = save(rows, current);
        return { ...record, busy: null };
      });
      if (reserve) {
        requireThat(checked.status === 'verified', 'IDENTITY', '后台没有确认唯一匹配的账号全名，未分配任务');
        requireThat(result.environment && !checked.changes.length, 'DRIFT', '浏览器环境有变化或读取失败，请先核对');
        const expires = Date.now() + duration;
        const changed = db.prepare('UPDATE locks SET expires=? WHERE account=? AND owner=?').run(expires, id, token);
        requireThat(changed.changes === 1, 'LEASE', '占用已失效');
        held = true;
        return {id, name: row.name, platform: row.platform, profileId: row.egoProfile, token, expires};
      }
      return action === 'inspect' ? {...checked, environment: result.environment, previous: s.baseline || null} : checked;
    } finally {
      if (!held) drop(root, id, token);
    }
  }
  async function run(action, args = {}) {
    requireThat(dataDir() === root, 'MOVED', '数据目录已变更，请先重启本地服务');
    if (action === 'list') {
      const rows=readRows();
      return {platforms,accounts:rows.map(row=>summary(row,db,rows))};
    }
    if (action === 'history') return db.prepare('SELECT at,account,action,result FROM events ORDER BY seq DESC LIMIT 80').all();
    if (action === 'profiles') {
      const profiles = await getProfiles();
      const rows = readRows();
      return profiles.map(p => ({...p, usedBy: rows.filter(r => r.egoProfile === p.id).map(r => r.id)}));
    }
    if (action !== 'add') requireThat(validAccountId(args.id), 'ID', '请指定完整账号 ID');
    const handlers = {add: configure, update: configure, pause: modify, resume: modify, baseline: modify, confirm: modify,
      renew: adjust, release: adjust, open: operate, login: operate, check: operate, inspect: operate, acquire: operate};
    requireThat(Object.hasOwn(handlers, action), 'ACTION', '不支持该操作');
    try {
      const result = await handlers[action](action, args);
      record(result.id || args.id, action, result.status || 'ok');
      return result;
    } catch (e) {
      const error = e instanceof AccountError ? e :
        new AccountError('OPERATION', '操作失败，请检查 Ego Lite、CLI 路径、配置绑定和数据目录');
      record(validAccountId(args.id) ? args.id : '', action, error.code);
      throw error;
    }
  }
  let ticking = false;
  async function tick() {
    if (ticking || root !== dataDir()) return;
    ticking = true;
    try {
      const due = db.prepare('SELECT account FROM timers WHERE due<=? ORDER BY due LIMIT 10').all(Date.now());
      for (const {account: id} of due) {
        const row = atomic(() => {
          const rows=readRows(), r = rows.find(a => a.id === id);
          if (!r?.shelfhub?.exclusive || !automatic(r) || r.shelfhub.paused || !r.shelfhub.interval || profileLock(db,rows,id)) return;
          const update = db.prepare('UPDATE timers SET due=? WHERE account=? AND due<=?')
            .run(Date.now() + r.shelfhub.interval * 60000, id, Date.now());
          if (update.changes) return r;
        });
        if (row) await run('check', {id, version: version(row)}).catch(() => {});
      }
    } finally { ticking = false; }
  }
  return {run, tick};
}
