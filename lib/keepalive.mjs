// 登录保活（v0.21.26）
//
// 为什么「配置容易掉」：
//   1. 之前只有「到点检测 / 到点采集」才碰一下店铺，两次之间可能十几个小时没有任何请求，
//      淘宝/千牛的会话、拼多多的 PASS_ID、抖店的 sessionid 都是**按活跃度**续期的，闲着就到期；
//   2. 检测完通常 handOff 就不管了，页面不会替站点产生后台心跳；
//   3. 真掉了以后没有自动补救，只能人工登一次。
//
// 保活做的事（每个店铺一趟，复用同一扇窗口，不额外开窗）：
//   ① 打开/复用这家店的窗口，停在**已登录才有意义的工作页**（platform.workUrl）；
//   ② 用 `page.fetch` 在工作页上发一次**带 cookie 的 GET**（v0.21.27）——
//      这就是一次真访问：站点自己的网关/心跳会把它当活跃并续期；ego 不让读 cookie，
//      但在页面里发请求自带凭据，所以不需要快照、也不需要把窗口晾在那儿；
//   ③ 顺便判会话：返回 2xx 且没落到 /login → 还活着；
//   ④ 已经掉了且存了密码 → 自动代填重登一次，重登成功也算保活成功；
//   ⑤ 还是不行就把账号标成「需人工验证」，界面会点名。
//
// 只发 GET 打工作页、不点任何业务按钮。

import { appendDebug } from './diagnostics.mjs';
import { findAccount, patchAccount } from './accounts.mjs';
import { readConfig } from './store.mjs';
import { getPassword } from './vault.mjs';
import { platformOf } from './platforms.mjs';
import { checkPatch } from './identity/login-check.mjs';
import { egoCheckAccount, egoOpenAccount, ensureEgoApp } from './ego-lifecycle.mjs';
import { egoPing } from './ego.mjs';
import { saveSessionCookies } from './cookies.mjs';
import { autoLogin } from './autologin.mjs';
import { normalizeLoginMode } from './login-modes.mjs';

export const KEEPALIVE_DEFAULTS = {
  on: true,          // 默认开着：掉了比多点一次更烦
  everyMin: 90,      // 每 90 分钟一趟
  dwellSec: 0,       // v0.21.27：默认不停留了 —— 一次 page.fetch 就是真访问，比晾 20 秒轻
  autoRelogin: true, // 掉了就用存着的密码自动重登
  autoStartEgo: true, // ego 没开着就自己拉起来（2026-12-08 用户确认「你起就好了」）
};

const MIN_EVERY = 30;
const MAX_EVERY = 24 * 60;

function sleep(ms) {
  // 不要 unref：await 的时候它必须能撑住事件循环，否则调用方（尤其命令行/独立进程）
  // 会在「只剩这个定时器」时直接退出，表现为 unsettled top-level await（2026-12-08 实测）。
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizeKeepalive(raw) {
  const r = (raw && typeof raw === 'object') ? raw : {};
  return {
    on: r.on !== false,
    everyMin: clampInt(r.everyMin, MIN_EVERY, MAX_EVERY, KEEPALIVE_DEFAULTS.everyMin),
    dwellSec: clampInt(r.dwellSec, 0, 120, KEEPALIVE_DEFAULTS.dwellSec),
    autoRelogin: r.autoRelogin !== false,
    autoStartEgo: r.autoStartEgo !== false,
  };
}

/** 保活要停的那个页面：优先平台的工作页（登录态才有意义），退回首页。 */
export function keepaliveTarget(account) {
  const p = platformOf(account && account.platform) || {};
  return String((account && account.url) || '').trim() || p.workUrl || p.homeUrl || '';
}

/** 这家店是不是该保活了（没过期、没被关掉、有窗口或能开窗口）。 */
export function keepaliveDue(account, cfg, now = new Date()) {
  const ka = normalizeKeepalive(cfg && cfg.keepalive);
  if (!ka.on) return false;
  if (!account) return false;
  const last = Date.parse(account.lastKeepaliveAt || account.lastCheckAt || '') || 0;
  if (!last) return true;
  return now.getTime() - last >= ka.everyMin * 60000;
}

/** 把一次保活结论写回账号（列表里就能看到「上次保活 hh:mm」）。 */
export function applyKeepaliveResult(account, result, now = new Date()) {
  const at = now.toISOString();
  const ok = Boolean(result && result.loggedIn);
  patchAccount(account.id, {
    lastKeepaliveAt: at,
    ...(ok
      ? { pendingLogin: false, needsUser: false, needsUserAt: '', needsUserReason: '', lastCheckError: '' }
      : {
        pendingLogin: true,
        needsUser: true,
        needsUserAt: at,
        needsUserReason: String((result && (result.reason || result.error)) || '保活失败，需要人工确认'),
        lastCheckError: String((result && (result.reason || result.error)) || ''),
      }),
  });
}

/**
 * 保活一趟。`opts.force` 忽略 on 开关与到期判断（界面上「现在保活一次」用）。
 * 返回 `{ ok, loggedIn, action, dwellSec, relogin, reason }`。
 */
export async function runKeepalive(accountId, opts = {}) {
  const account = findAccount(accountId);
  if (!account) return { ok: false, code: 'gone', error: '账号不存在' };
  const cfg = readConfig();
  const ka = normalizeKeepalive(cfg.keepalive);
  if (!ka.on && !opts.force) return { ok: true, skipped: 'off', loggedIn: false };
  const dwellSec = opts.dwellSec != null ? clampInt(opts.dwellSec, 0, 120, ka.dwellSec) : ka.dwellSec;

  // ① ego 没开着就拉起来（保活天然要窗口；2026-12-08 用户确认允许自动启动）
  if (ka.autoStartEgo) {
    const up = await ensureEgoApp(cfg).catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
    if (!up || up.ok === false) {
      const reason = 'ego 没开着，而且没能启动：' + String((up && up.error) || '未知原因');
      appendDebug('keepalive-ego-start-failed', { id: account.id, reason });
      applyKeepaliveResult(account, { loggedIn: false, reason });
      return { ok: false, code: 'ego_start_failed', error: reason, loggedIn: false };
    }
  }

  // ② 打开/复用窗口，停在工作页
  let opened = null;
  try {
    opened = await egoOpenAccount(account, 'check');
  } catch (e) {
    const reason = '打开窗口失败：' + String((e && e.message) || e);
    appendDebug('keepalive-open-failed', { id: account.id, reason });
    applyKeepaliveResult(account, { loggedIn: false, reason });
    return { ok: false, code: 'open_failed', error: reason, loggedIn: false };
  }

  // ② 在工作页发一次带 cookie 的 GET（这就是「真访问」），顺带判会话
  const targetUrl = keepaliveTarget(findAccount(account.id) || account);
  const pingSpace = String((opened && opened.space) || account.egoSpace || '');
  const pingId = Number((opened && opened.spaceId) || account.egoSpaceId || 0) || 0;
  let ping = await egoPing({ space: pingSpace, spaceId: pingId, profileId: account.egoProfile || '', url: targetUrl }, { timeoutMs: 90000 })
    .catch((e) => ({ ok: false, error: String((e && e.message) || e) }));
  // 掉了以后再给一次停留机会（某些站点要页面真跑一会儿才续期），dwellSec 默认 0
  if (ping && ping.loginWall && dwellSec > 0) {
    await sleep(dwellSec * 1000);
    ping = await egoPing({ space: pingSpace, spaceId: pingId, profileId: account.egoProfile || '', url: targetUrl }, { timeoutMs: 90000 })
      .catch(() => ping);
  }
  const pingAlive = Boolean(ping && ping.ok && !ping.loginWall && Number(ping.status || 0) > 0 && Number(ping.status || 0) < 400);

  // ③ 判会话：page.fetch 说还在就直接算活着，省掉一次接管；否则按原来的只读检测
  const fresh = findAccount(account.id) || account;
  let check = pingAlive
    ? { ok: true, loggedIn: true, evidence: 'fetch', url: (ping && ping.respUrl) || targetUrl, reason: '', status: ping.status, bytes: ping.bytes }
    : await egoCheckAccount(fresh, { silent: true }).catch((e) => ({ ok: false, loggedIn: false, reason: String((e && e.message) || e) }));
  let relogin = null;

  // ④ 掉了就自动重登一次（有密码、且是密码登录）
  const canRelogin = ka.autoRelogin && normalizeLoginMode(fresh.loginMode) !== 'qrcode' && String(fresh.loginName || '').trim();
  if (!check.loggedIn && canRelogin) {
    let pw = '';
    try { pw = getPassword(fresh.id) || ''; } catch { pw = ''; }
    if (pw) {
      const r = await autoLogin(fresh, { password: pw, backend: 'egolite', cfg }).catch((e) => ({ ok: false, code: 'THROW', error: String((e && e.message) || e) }));
      relogin = { code: r.code || '', ok: Boolean(r.ok), error: r.error || r.hint || '' };
      // 提交后站点写 cookie 有几秒延迟：复核几次再说结论
      for (let i = 0; i < 4 && !(check && check.loggedIn); i++) {
        await sleep(1500);
        check = await egoCheckAccount(findAccount(account.id) || fresh, { silent: true }).catch(() => check);
      }
    }
  }

  const loggedIn = Boolean(check && check.loggedIn);
  const at = new Date();
  if (loggedIn) {
    // 顺手留一份 cookie 快照：真掉了能拿它恢复（cookies.mjs 里按账号加密存）
    if (Array.isArray(opened && opened.cookies) && opened.cookies.length) {
      try { saveSessionCookies(findAccount(account.id) || fresh, opened.cookies); } catch { /* 存不了不影响结论 */ }
    }
    patchAccount(account.id, {
      ...checkPatch({ ok: true, loggedIn: true, evidence: check.evidence, reason: check.reason, url: check.url || (opened && opened.url) || '' }, at.toISOString()),
    });
  }
  const result = {
    ok: loggedIn,
    loggedIn,
    action: loggedIn ? (relogin ? 'relogin' : 'kept') : 'failed',
    dwellSec,
    hit: pingAlive ? { status: ping.status, bytes: ping.bytes, ms: ping.ms, url: ping.respUrl } : null,
    space: (opened && opened.space) || (check && check.space) || '',
    url: (check && check.url) || (opened && opened.url) || '',
    evidence: (check && check.evidence) || '',
    reason: loggedIn ? '' : String((check && check.reason) || '保活后仍然没有登录态'),
    relogin,
  };
  applyKeepaliveResult(account, result, at);
  appendDebug('keepalive', { id: account.id, ok: loggedIn, action: result.action, dwellSec, hit: result.hit && result.hit.status, relogin: relogin && relogin.code });
  return result;
}

/** 心跳里调用：把到期的店铺排一趟（串行，避免同时开一堆窗口）。 */
export async function keepaliveTick(log) {
  const cfg = readConfig();
  const ka = normalizeKeepalive(cfg.keepalive);
  if (!ka.on) return 0;
  const { loadAccounts } = await import('./accounts.mjs');
  const due = loadAccounts().filter((a) => keepaliveDue(a, cfg));
  if (!due.length) return 0;
  let ran = 0;
  for (const a of due) {
    try {
      const r = await runKeepalive(a.id, {});
      ran += 1;
      if (log && log.info) log.info('保活 ' + a.name + '：' + (r.loggedIn ? '登录态正常' : '需要人工确认'));
    } catch (e) {
      appendDebug('keepalive-tick-failed', { id: a.id, error: String((e && e.message) || e) });
    }
  }
  return ran;
}
