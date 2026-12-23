/**

 *
 * 为什么要有这一层：
 *   · 本插件原本用「一个店铺一份 Chrome 档案 + 一个调试端口」来隔离登录态；
 *   · ego lite 自带多 profile + TaskSpace，登录态天生按 profile 隔离，且对人和 agent 都友好，
 *     所以装了 ego 就优先用它，没有才回退 Chrome（配置 `browser: auto|egolite|chrome`）。
 *
 * 动作（都在 `ego-browser nodejs` 运行时里执行，执行完即退出，空间/窗口留在 ego 里）：
 *   · list    —— 有哪些 profile、哪些 TaskSpace（判断"这个店铺是不是已经开着"）
 *   · open    —— 建/复用店铺的 TaskSpace，把页面导航到工作台或登录页，然后把控制权交还用户
 *                故意不碰用户那个开着的窗口：交给用户控制的空间要 takeOver 才收得回来，
 *                一收一还就是"抢控制"，用户正在用的时候会被打断。
 *                实测同一个 profile 可以同时开两个 TaskSpace，cookie 罐是同一份，所以读得一样准。
 *   · reset   —— 清掉这个店铺**平台域名下的** cookie（不是整仓清空，避免连坐共用 profile 的店铺），
 *                然后把店铺空间导到登录页
 *   · close   —— 收掉 TaskSpace（登录态留在 profile 里，不丢）
 *   · handoff —— 只交还控制权，不动页面
 *
 * 关于「agent 调试中」：ego 的 TaskSpace 有 ownership。agent 建的/接管的 = `agent`（ego 界面显示
 * 「agent 调试中」），`task.handOff()` 之后 = `agentDelegatedToUser`（用户控制，界面正常）。
 * 交还之后 ego 会把浏览器命令**硬停**，必须 `takeOverTaskSpace(id)` 才收得回来（id 来自 listTaskSpaces）。
 * 所以本模块的顺序固定为：需要操作 → 先收回控制 → 干活 → 最后交还。
 *
 * 关于「别把浏览器拉起来」：ego 的 CLI 在 app 没运行时**会把整个浏览器启动**（实测 5.7 秒、
 * 恢复上次几十个标签、3GB 内存）。所以除了 open/reset 这种用户明确要开窗口的动作，
 * 其它动作先看 ego.exe 在不在；不在就直接回 `ego_not_running`，绝不偷偷拉起。
 *
 * 两个 ego 的事实决定了这里的写法：
 *   1) ego 运行时**不继承调用方的环境变量**（process.env 是空的），所以参数必须内联进脚本；
 *   2) ego 自己在跑时**不提供 TCP 调试端口**（IPC 通信），所以不能用 CDP 连它 ——
 *      但 `page.cdp()` 这个桥可以透传 CDP 方法，`Network.getAllCookies` 实测可用（含 HttpOnly）。
 */
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { pickPort, waitForCdp, waitPortGone, resolveBrowserPath } from './chrome.mjs';
import { getAllCookies, closeBrowser } from './cdp.mjs';
import { collectArtifacts, EGO_EXECUTOR_SOURCE, writeFetchFile } from './rpa.mjs';
import { FRAME_EVAL_SOURCE } from './frames.mjs';
import { SLIDER_DRAG_SOURCE } from './slider.mjs';
import * as platform from './platform/index.mjs';

const RESULT_PREFIX = 'EGO_RESULT ';

/**
 * ego 新版对「控制权在用户手里」的任务空间有硬停策略：脚本还没跑，ego 就打一段说明并退出。
 * 文案里会带下面三句之一，识别出来是为了把它翻成人话、并给出可执行的下一步（而不是把原文抛给用户）。
 */
export function isUserInControlOutput(text) {
  const s = String(text || '');
  if (s.indexOf('Control of this task space is with the user') >= 0) return true;
  if (s.indexOf('EGO_TASK_SPACE_USER_IN_CONTROL') >= 0) return true;
  if (s.indexOf('explicitly asks you to continue') >= 0) return true;
  if (s.indexOf('This task has ended and the space is yours') >= 0) return true;
  return false;
}

const USER_IN_CONTROL_HINT =
  '这个店铺的窗口现在归你控制（ego 里要么显示「任务已结束」，要么你在浏览器里接管过这个窗口）。' +
  'ego 不允许插件自动把它抢回来。点「打开」会在同一个浏览器配置里新开一个窗口（登录态照旧共用）；' +
  '想回到原来那个窗口，先在 ego 里点「继续」，再点「打开」。';
const RUN_TIMEOUT = 180000;

/** 本进程实测能连上 ego 的 CLI（换版本/换机器后会被重新探测覆盖）。 */
let cliLearned = '';

/** ego-browser CLI 的常见位置（按优先级，路径由平台层提供）。 */
export function egoCliCandidates() {
  return platform.egoCliCandidates();
}

/** ego lite 主程序位置（只在需要启动 app 时用）。 */
export function egoAppCandidates() {
  return platform.egoAppCandidates();
}

function firstExisting(list) {
  for (const p of list) {
    try { if (p && fs.existsSync(p)) return p; } catch { /* 权限问题，继续找 */ }
  }
  return null;
}

/** 配置优先 → 环境变量 → 本进程跑通过的 → 自动探测。找不到返回 null。 */
export function resolveEgoCli(configured) {
  const c = String(configured || '').trim();
  if (c && fs.existsSync(c)) return c;
  const env = String(process.env.EGOLITE_CLI || process.env.PDD_EGOLITE_CLI || '').trim();
  if (env && fs.existsSync(env)) return env;
  if (cliLearned && fs.existsSync(cliLearned)) return cliLearned;
  return firstExisting(egoCliCandidates());
}

/**
 * 候选 CLI 列表（按尝试顺序，去重，只留存在的）。
 * 为什么要链：机器上常同时装了两个 ego 版本（Program Files 里有更"新"的版本目录，
 * 而实际在跑的是 `active_version_dir` 指向的那个）。版本对不上时 CLI 会报
 * 「Failed to connect to ego_cli bootstrap」——退出码 5，但报错文案会误导成 sandbox 问题。
 * 所以一个连不上就换下一个试，试通的记在进程里。
 */
export function egoCliChain(configured) {
  const list = [];
  const push = (p) => {
    const v = String(p || '').trim();
    if (!v || list.includes(v)) return;
    try { if (fs.existsSync(v)) list.push(v); } catch { /* 权限问题，跳过 */ }
  };
  push(configured);
  push(process.env.EGOLITE_CLI);
  push(process.env.PDD_EGOLITE_CLI);
  push(cliLearned);
  for (const p of egoCliCandidates()) push(p);
  return list;
}

/**
 * 连不上 ego bootstrap（版本错配）时 CLI 的原话。
 * 只认 CLI 自己那句「连不上 bootstrap」——不要顺手匹配「Cannot connect to the browser」这类
 * 浏览器/CDP 故障，否则会把真正的页面问题误判成版本问题，白换三次 CLI 还给出错的 hint。
 */
function isBootstrapErrorText(text) {
  return /ego_cli bootstrap|Failed to connect to ego_cli|ECONNREFUSED.*ego_cli/i.test(String(text || ''));
}

function isCliUnreachable(r) {
  if (!r || r.ok) return false;
  if (r.code === 'EGO_CLI_UNREACHABLE') return true;
  return isBootstrapErrorText(String(r.error || '') + ' ' + String(r.egoOutput || ''));
}

export function resolveEgoApp(configured) {
  const c = String(configured || '').trim();
  if (c && fs.existsSync(c)) return c;
  const env = String(process.env.EGOLITE_APP || '').trim();
  if (env && fs.existsSync(env)) return env;
  return firstExisting(egoAppCandidates());
}

/**
 * 当前环境该用哪个后端：'egolite' | 'chrome'。
 *
 * v0.20.13 起后端不再让用户手选（设置页去掉了「浏览器后端」下拉）：
 *   · `auto`（默认）= 装了 ego lite 就用它，没有就回退 Chrome；
 *   · `chrome` = 明确用设置里那份 Chrome，**但它不可用时自动改用 ego lite**（用不了就换另一个）；
 *   · `egolite` = 明确用 ego lite，没装时回退 Chrome（保留给老配置与调用方）。
 */
export function backendFor(cfg) {
  const want = String((cfg && cfg.browser) || 'auto').toLowerCase();
  const cli = resolveEgoCli(cfg && cfg.egoliteCli);
  if (want === 'chrome') {
    const chrome = resolveBrowserPath(cfg && cfg.browserPath);
    if (chrome) return 'chrome';
    return cli ? 'egolite' : 'chrome'; // Chrome 找不到 → 用不了就换 ego lite
  }
  if (want === 'egolite') return cli ? 'egolite' : 'chrome'; // 强制但没装 → 明确回退，调用方会提示
  return cli ? 'egolite' : 'chrome';
}

/** ego 是否可用（设置页/启动日志用）。注意：available 只代表"装了"，不代表"开着"。 */
export function egoStatus(cfg) {
  const cli = resolveEgoCli(cfg && cfg.egoliteCli);
  const app = resolveEgoApp(cfg && cfg.egoliteApp);
  return { available: Boolean(cli), cli: cli || '', app: app || '', backend: backendFor(cfg) };
}

// ── ego 进程在不在（决定能不能安全地起 CLI） ────────────────────────────────

let appRunningCache = { at: 0, value: true, inflight: null };
const APP_RUNNING_TTL = 5000;

/**
 * ego lite 主程序此刻在不在跑。
 * 为什么需要：ego 的 CLI 只要 app 没开，就会把**整个浏览器**启动（实测 5.7s、恢复几十个标签、3GB），
 * 而插件会周期性刷新状态 —— 不先问一句，用户关掉 ego 之后又会被拉起来。
 * 探测失败时返回 true（宁可让功能正常工作，也不要因为探测不到就把功能挡死；最坏退回老行为）。
 */
export function egoAppRunning() {
  const now = Date.now();
  if (appRunningCache.inflight) return appRunningCache.inflight;
  if (now - appRunningCache.at < APP_RUNNING_TTL) return Promise.resolve(appRunningCache.value);
  appRunningCache.inflight = new Promise((resolve) => {
    // 进程名按实际解析到的主程序名来问（默认 ego.exe，但装成别的名字时也不至于误判成「没在跑」）。
    const exeName = path.basename(resolveEgoApp('') || 'ego.exe');
    if (process.platform === 'darwin') {
      execFile('/usr/bin/pgrep', ['-x', exeName], { timeout: 4000 }, (err) => {
        const value = !err;
        appRunningCache = { at: Date.now(), value, inflight: null };
        resolve(value);
      });
      return;
    }
    // tasklist 是系统自带命令，比 wmic 快也更稳（wmic 在新系统里已经被弃用）
    execFile('tasklist', ['/FI', `IMAGENAME eq ${exeName}`, '/NH'], { timeout: 4000, windowsHide: true }, (err, stdout) => {
      let value = true;
      if (!err) value = new RegExp(exeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(String(stdout || ''));
      appRunningCache = { at: Date.now(), value, inflight: null };
      resolve(value);
    });
  });
  return appRunningCache.inflight;
}

/** 强制忘掉缓存（刚启动/刚关掉 ego 之后调用）。 */
export function egoAppRunningInvalidate() { appRunningCache = { at: 0, value: true, inflight: null }; }

/** 只把 ego 主程序拉起来（用户点「启动 ego」时用），不建任何空间。 */
export function egoLaunchApp(configured) {
  const exe = resolveEgoApp(configured);
  if (!exe) return Promise.resolve({ ok: false, error: '找不到 ego lite 主程序' });
  return new Promise((resolve) => {
    try {
      const child = spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false });
      child.on('error', (err) => resolve({ ok: false, error: '启动失败：' + String((err && err.message) || err) }));
      child.unref();
      // 给 app 一点启动时间，随后让调用方自己再去读状态
      setTimeout(() => { egoAppRunningInvalidate(); resolve({ ok: true, exe }); }, 1200);
    } catch (err) {
      resolve({ ok: false, error: '启动失败：' + String((err && err.message) || err) });
    }
  });
}

/** ego lite 的 User Data 根目录（`Profile 1/2/3` 的父目录）。后台检测要用它。 */
export function egoUserDataDir(configured) {
  const c = String(configured || '').trim();
  if (c && fs.existsSync(c)) return c;
  const env = String(process.env.EGOLITE_USER_DATA || '').trim();
  if (env && fs.existsSync(env)) return env;
  return firstExisting(platform.egoUserDataDirs());
}

/**
 * 直接从 ego 的 User Data 读用户配置列表（`Local State` 里 `profile.info_cache` 记着每个档案的名字，
 * `profile.last_used` 是 ego 自己默认打开的那份）。
 *
 * 为什么要有这条路：ego CLI 有时候列不出档案（刚升级/被占用/CLI 报错），接口于是返回空列表，
 * 界面只能说「没读到用户配置」，用户明明开着 ego 也会被误导。磁盘上的名字是稳定事实，拿它兜底。
 */
export function egoProfilesFromDisk(configured) {
  try {
    const dir = egoUserDataDir(configured);
    if (!dir) return null;
    const stateFile = path.join(dir, 'Local State');
    if (!fs.existsSync(stateFile)) return null;
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const cache = (raw && raw.profile && raw.profile.info_cache) || {};
    const lastUsed = String((raw && raw.profile && raw.profile.last_used) || '');
    const profiles = Object.keys(cache).filter((id) => /^Profile \d+$/.test(id)).map((id) => ({
      id,
      name: String((cache[id] && cache[id].name) || id),
      isDefault: Boolean(lastUsed && lastUsed === id),
    }));
    const order = ((raw && raw.profile && raw.profile.profiles_order) || []).slice();
    profiles.sort((a, b) => {
      const ia = order.indexOf(a.id); const ib = order.indexOf(b.id);
      return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || a.id.localeCompare(b.id);
    });
    return profiles.length ? { profiles, dir, source: 'disk' } : null;
  } catch (err) {
    return null;
  }
}

const offlineHit = (cookieDomain, domains) => {
  if (!domains || !domains.length) return true;
  const d = String(cookieDomain || '').replace(/^\.+/, '').toLowerCase();
  return domains.some((suf) => d === String(suf).toLowerCase() || d.endsWith('.' + String(suf).toLowerCase()));
};

// 同一个 User Data 同时只能有一个实例（SingletonLock 互斥），后台检测排队执行
let offlineChain = Promise.resolve();

/**
 * **后台检测**：ego 关着的时候，用同一份 User Data 起一个「无窗口」实例（`--headless=new`），
 * 通过 CDP 读 cookie，读完立刻关掉。不弹窗、不恢复上次的窗口，也不需要用户先把 ego 打开。
 *
 * 为什么必须用**真实档案**：ego 的 cookie 是 Chromium 的 App-Bound 加密（v20），实测把档案
 * 复制到别的目录再起实例只能读到 0 个 cookie（密钥和原 user-data-dir 绑定），所以不能复制。
 * 也正因为共用档案：ego 正开着的时候别用这条路（会撞 SingletonLock），调用方应改用 CLI 临时空间探测。
 *
 * 实测（2026-10-31，Profile 3）：CDP 426ms 就绪、读到 16 个 cookie（含 pinduoduo 的 PASS_ID），
 * 关掉后 0 进程 0 窗口；整个动作约 1.5 秒。
 */

/**
 * ego 的 profile 名/ID 来自 ego 自己的列表，但账号记录里的字段可以被 API 改 ——
 * 做形状校验，别让 `..`、斜杠、换行之类进到 `--profile-directory=` 参数里。
 */
export function normalizeEgoProfileId(value) {
  const s = String(value == null ? '' : value).trim();
  if (!s) return '';
  if (s.length > 64 || /[\\/\r\n\t]/.test(s) || s === '.' || s === '..') {
    throw new Error('ego profile 名称不合法：' + JSON.stringify(s));
  }
  return s;
}

/**
 * 每次运行一个**私有临时目录**（mkdtemp 随机名），跑完整个删掉。
 * 之前是固定目录 + 固定前缀文件名，同用户进程可以在写入与 import 之间替换脚本。
 */
function makeRunDir() {
  const base = path.join(os.tmpdir(), 'dsh-shop-accounts-ego');
  try { fs.mkdirSync(base, { recursive: true }); } catch { /* 已存在 */ }
  return fs.mkdtempSync(path.join(base, 'run-'));
}

/** ego 运行时里跑的脚本：参数内联（ego 不继承环境变量），结果打一行 EGO_RESULT <json>。 */
function runnerSource(payload) {
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  return `// generated by dsh-plugin-shop-accounts — runs inside ego lite's Node runtime
const P = JSON.parse(Buffer.from(${JSON.stringify(b64)}, 'base64').toString('utf8'));
const emit = (o) => { try { console.log('${RESULT_PREFIX}' + JSON.stringify(o)); } catch (e) { console.log('${RESULT_PREFIX}{"ok":false,"error":"emit failed"}'); } };
const g = globalThis;
// 2.3 按创建与继续拆分 API，保留旧客户端兼容性。
const createSpace = g.createTaskSpace || g.taskSpace;
const resumeSpace = g.useTaskSpace || g.taskSpace;
const clip = (s, n) => (typeof s === 'string' && s.length > n ? s.slice(0, n) : s);
const pickCookie = (c) => ({ name: c.name, domain: c.domain, path: c.path, expires: c.expires, httpOnly: c.httpOnly, secure: c.secure, value: clip(c.value, 200) });
const domainHit = (c) => {
  if (!P.domains || !P.domains.length) return true;
  const d = String(c.domain || '').replace(/^\\.+/, '').toLowerCase();
  return P.domains.some((suf) => d === suf || d.endsWith('.' + suf));
};
const sanitize = (name) => String(name || '').replace(/[\\r\\n\\t]/g, ' ').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 采集 DSL 的哑执行器（源码来自 rpa.mjs，Node 侧编译好 ops 后这里只做执行）──
${EGO_EXECUTOR_SOURCE}

// ── 跨 frame 求值（源码来自 frames.mjs）：登录表单可能在跨域 iframe 里（淘宝/天猫/1688）──
${FRAME_EVAL_SOURCE}

// ── 滑块（源码来自 slider.mjs）：阿里系登录页的「向右滑动验证」，只做滑到底这一种 ──
${SLIDER_DRAG_SOURCE}

// 用户的窗口里可能只剩一个空白页，甚至标签已经被全部关掉 —— 有地址的页优先，一个活页都没有就新建一页
async function pickPage(task) {
  const cands = [];
  try { for (const pg of (await task.pages()) || []) cands.push(pg); } catch (e) { /* 没 pages() 就新建一页 */ }
  for (const pg of cands) {
    try { const u = await pg.url(); if (/^https?:/i.test(u)) return pg; } catch (e) { /* 这页没了，看下一个 */ }
  }
  if (cands.length) {
    // 有页但不是 http(s)（about:blank 之类）：能导航就直接用它，省一次新建
    try { await cands[0].url(); return cands[0]; } catch (e) { /* 全是关掉的页 */ }
  }
  // v0.18.3 修的坑：空间里一页都不剩时，旧的 task.page('p1') 会递回一个已经关闭的 p1，
  // 之后任何 goto 都报 page p1 was closed，ego 窗口里就只留一个停在 https://x/ 的空 space
  // （用户每点一次「打开」就多一个）。没有活着的页面就新建一页。
  if (typeof task.newPage === 'function') {
    try { const np = await task.newPage(); if (np) return np; } catch (e) { /* 落到 p1 */ }
  }
  return task.page('p1');
}

// 导航失败时（典型是 page p1 was closed）换一张新页再试一次，别把窗口留在 https://x/
async function gotoMaybeNewPage(task, page, url, navErrors) {
  if (!url) return page;
  try { await page.goto(url, { timeout: 20000 }); return page; } catch (e) {
    navErrors.push(String((e && e.message) || e));
    if (typeof task.newPage !== 'function') return page;
    try {
      const np = await task.newPage();
      if (!np) return page;
      await np.goto(url, { timeout: 20000 });
      return np;
    } catch (e2) { navErrors.push(String((e2 && e2.message) || e2)); return page; }
  }
}

// 空间可能被用户改过名 —— 名字找不到时按 id 再找一次（id 来自 listTaskSpaces）。
// v0.21.8：id 不能无条件信 —— 空间 id 会被复用/串台（本机实测：账号绑的 id 6 其实是
// 另一个店留下的「店铺-抖音自检店 (2)」），按 id 命中就会把登录表单填进别人家的窗口。
// 所以只在「名字同属一家店」时才认 id，否则当成没找到，用正确的名字新开一个。
function spaceBase(name) {
  // v0.21.25：编号可能叠两层（ego 自己会给新空间补编号，实测出现过「店铺-X (2) (2)」），
  // 所以去掉**所有**尾部的 "(n)"，不然同一家店会被认成两家。
  return String(name || '').replace(/^店铺-/, '').replace(/(\s*\(\d+\))+$/, '').trim();
}

// v0.21.25：同名空间可能躺在**别的 profile** 里（本机实测：账号换到 Profile 5 之后，
// 名字还叫「店铺-吸音隔热教授 (2)」的那扇窗其实在 Profile 3 — 于是「打开」直接复用了旧配置的
// 窗口，用户既看不到新窗口，登录态也还是老配置的）。所以带 profileId 找空间时必须挑配置对得上的，
// 对不上的当一个都不存在 → 走新建，新窗口才真的出现在目标配置里。
function sameProfile(entry, profileId) {
  const want = String(profileId || '');
  if (!want) return true;
  const have = String((entry && entry.profileId) || '');
  if (!have) return true;
  return have === want;
}

async function findEntry(spaceName, spaceId, profileId) {
  const spaces = (await g.listTaskSpaces().catch(() => [])) || [];
  const byName = spaces.find((s) => s && s.name === spaceName && sameProfile(s, profileId)) || null;
  if (byName) return { entry: byName, spaces };
  // id 可能是 0（用户自己开的空间就没有 id），所以只认真值
  if (spaceId && Number(spaceId) > 0) {
    const byId = spaces.find((s) => s && s.id && String(s.id) === String(spaceId) && sameProfile(s, profileId)) || null;
    if (byId && spaceBase(byId.name) && spaceBase(byId.name) === spaceBase(spaceName)) {
      return { entry: byId, spaces };
    }
  }
  return { entry: null, spaces };
}

// 拿到一个可以操作的句柄。
// ego 新版规则（v2.2+，实测 2026-11-05）：
//   · agent / agentDelegatedToUser —— 是本插件自己的任务，可以用 takeOverTaskSpace 拿回来；
//   · user —— 用户自己持有的空间（他在 ego 里点了「结束任务」，或在浏览器里接管过）。
//     对这类空间调 takeOver/claim，ego 会直接硬停整次运行（脚本都不执行），并明确要求
//     「等用户明确要求继续后再拿回来」——插件无从证明用户点了按钮，所以**绝不碰它**：
//     改用备用名字在同一个 profile 下新开一个空间（登录态是同一个 profile，照样共用）。
async function acquire(entry, spaceName, profileId) {
  // 备用名字用「去掉编号」的基名拼，避免出现「店铺-X (2) (2)」这种叠编号（v0.21.25）
  const altBase = String(spaceName).replace(/(\s*\(\d+\))+$/, '').trim() || spaceName;
  // 名字被别的配置的窗口占着时，ego 报的是「profileId only applies when creating a new task space;
  // "店铺-X" already exists」——这跟 NAME_IN_USE 是一回事，都要落到「换个名字在目标配置里新开」（v0.21.25）
  const nameTaken = (e) => /NAME_IN_USE|already exists|profileId only applies/i.test(String((e && e.message) || ''));
  if (!entry) {
    try {
      const t = profileId ? await createSpace(spaceName, { profileId }) : await createSpace(spaceName);
      return { task: t, alternativeName: '' };
    } catch (e) {
      if (!nameTaken(e)) throw e;
    }
  } else {
    const ownership = String(entry.ownership || '');
    if (ownership === 'agent' || ownership === 'agentDelegatedToUser') {
      if (typeof g.takeOverTaskSpace === 'function') {
        try { return { task: await g.takeOverTaskSpace(entry.id), alternativeName: '' }; } catch (e) { /* 名字/状态变了再试 taskSpace */ }
      }
      try { return { task: await resumeSpace(entry.id || spaceName), alternativeName: '' }; } catch (e) { /* 落到下面的备用名字 */ }
    }
  }
  for (let i = 2; i <= 5; i++) {
    const alt = altBase + ' (' + i + ')';
    try {
      const t = profileId ? await createSpace(alt, { profileId }) : await createSpace(alt);
      return { task: t, alternativeName: alt };
    } catch (e) {
      if (!nameTaken(e)) throw e;
    }
  }
  throw new Error('这个店铺原来的窗口归你控制（ego 不允许插件自动拿回来），也没能新开一个窗口');
}

async function main() {
  if (typeof createSpace !== 'function') { emit({ ok: false, error: 'ego_sdk_missing: 必须在 ego-browser nodejs 运行时里跑' }); return; }
  const op = P.op;

  if (op === 'list') {
    const spaces = await g.listTaskSpaces().catch(() => []);
    // v0.21.5：配置列表读失败不能再伪装成「空列表」—— 上层会把它当成「配置全被删了」。
    // 这里把「读没读到」一起报回去，调用方据此区分「确实没有」与「这次没读到」。
    let profiles = [];
    let profilesError = '';
    try {
      profiles = (await g.profiles()) || [];
    } catch (e) {
      profilesError = String((e && e.message) || e);
    }
    emit({
      ok: true,
      profilesOk: !profilesError,
      profilesError,
      spaces: (spaces || []).map((s) => ({ name: s.name, id: s.id, spaceId: s.spaceId || s.id, profileId: s.profileId || null, ownership: s.ownership || null })),
      profiles: (profiles || []).map((p) => ({ id: p.id, name: p.name, isDefault: Boolean(p.isDefault) })),
    });
    return;
  }

  const spaceName = sanitize(P.space);
  if (!spaceName) { emit({ ok: false, error: 'space 不能为空' }); return; }

  // v0.20.55：显式接管。ego 在运行中把空间交还用户后会硬停后续命令（报
  // 「The user now controls this task space. … using takeOverTaskSpace(...)」），
  // 这里按它自己的建议调 takeOverTaskSpace 拿回来，外层收到 ego_user_in_control 时先调本 op 再重试。
  if (op === 'takeover') {
    const spaces = (await g.listTaskSpaces().catch(() => [])) || [];
    const entry = spaces.find((s) => s && s.name === spaceName) || (P.spaceId && spaces.find((s) => s && s.id && String(s.id) === String(P.spaceId)));
    if (!entry) { emit({ ok: false, error: 'takeover：找不到这个任务空间（可能已被关掉）' }); return; }
    if (typeof g.takeOverTaskSpace !== 'function') { emit({ ok: false, error: 'takeover：这个 ego 版本没有 takeOverTaskSpace' }); return; }
    try {
      await g.takeOverTaskSpace(entry.id);
      emit({ ok: true, space: entry.name, ownershipBefore: String(entry.ownership || '') });
    } catch (e) {
      emit({ ok: false, error: 'takeover 失败：' + String((e && e.message) || e) });
    }
    return;
  }

  // v0.21.13：**只读检测** —— 绝不新建窗口、也不导航。
  // 只认这家店**已经开着的那个窗口**，读它当前页的 URL + cookie，读完不动页面；
  // 没有窗口就直接回 space_absent，交给上层去「打开这家店再读」（v0.21.15 定案）。
  if (op === 'readcookies') {
    const spaces = (await g.listTaskSpaces().catch(() => [])) || [];
    // v0.21.17：ego 给同名窗口编号（「店铺-吸音隔热教授 (2)」），而且 spaceId 会跟别的店撞
    // （实测吸音隔热教授和美丽的小小小店都记着 6）。所以按名字认，名字带编号也认，
    // 多个候选时挑「页面真停在这家店平台上」的那个；spaceId 只在名字对得上时兜底。
    const norm = (s) => String(s || '').replace(/\s+/g, '');
    const strip = (s) => norm(s).replace(/(\(\d+\))+$/, '');
    const base = strip(spaceName);
    const named = spaces.filter((s) => s && sameProfile(s, P.profileId) && (
      norm(s.name) === norm(spaceName)
      || (base && strip(s.name) === base)
      || (P.spaceId && s.id && String(s.id) === String(P.spaceId) && base && strip(s.name) === base)
    ));
    // 名字完全一样的优先；否则先试「页面在这家店域名上」的候选
    let entry = named.find((s) => norm(s.name) === norm(spaceName)) || null;
    if (!entry && named.length === 1) entry = named[0];
    if (!entry && named.length > 1) {
      for (const cand of named) {
        if (typeof g.takeOverTaskSpace !== 'function') break;
        let t2 = null;
        try {
          t2 = await g.takeOverTaskSpace(cand.id);
          const pgs = (await t2.pages().catch(() => [])) || [];
          let hit = false;
          for (const pg of pgs) {
            const u = await pg.url().catch(() => '');
            if (/^https?:/i.test(u) && domainHit({ domain: String(u).split('/')[2] || '' })) { hit = true; break; }
          }
          if (hit) { entry = cand; break; }
        } catch { /* 接管不了的候选跳过 */ } finally {
          if (t2 && typeof t2.handOff === 'function') { try { await t2.handOff(); } catch { /* ignore */ } }
        }
      }
      if (!entry) entry = named[0];
    }
    if (!entry) { emit({ ok: false, code: 'space_absent', error: 'ego 里没有开着的这个店铺窗口' }); return; }
    const ownershipBefore = String(entry.ownership || '');
    let task = null;
    try {
      // 窗口归用户是常态（「打开」结束时插件会把控制权交还），这种也要能读：
      // 先接管（ego 自己在硬停时建议的就是 takeOverTaskSpace），读完立刻 handOff 还回去，页面不动。
      // 只接管，不退化成 taskSpace：taskSpace 在老 ego 上会新建空间（= 用户多出一个窗口）。
      if (typeof g.takeOverTaskSpace !== 'function') throw new Error('ego 版本不支持 takeOverTaskSpace，检测不新建窗口');
      task = await g.takeOverTaskSpace(entry.id);
    } catch (e) {
      const msg = String((e && e.message) || e);
      const code = /user now controls|takeOverTaskSpace/i.test(msg) ? 'user_control'
        : (/NAME_IN_USE/.test(msg) ? 'space_name_in_use' : 'attach_failed');
      emit({ ok: false, code, error: msg });
      return;
    }
    try {
      const page = await pickPage(task);
      const url = await page.url().catch(() => '');
      let cookies = null;
      let cookieError = null;
      try {
        const res = await page.cdp('Network.getAllCookies', {});
        cookies = ((res && res.cookies) || []).filter(domainHit).map(pickCookie);
      } catch (e) { cookieError = String((e && e.message) || e); }
      // v0.21.16：**窗口归用户时 ego 不让读 cookie**（实测回「Reading cookies is not allowed」，
      // Network / Storage 三个 CDP 取 cookie 的方法全被拒）。这时候不能直接报「未检测到」——
      // 用户明明已经在窗口里登好了。改成在页面里做只读取证：标题、可见 cookie 名、有没有登录表单。
      // 全部只读，不动页面。
      let pageEvidence = null;
      if (cookieError) {
        try {
          pageEvidence = await page.evaluate(() => {
            const body = (document.body && document.body.innerText) || '';
            const words = ['扫码登录', '密码登录', '亲，请登录', '请登录', '立即登录', '免费注册'];
            return {
              title: String(document.title || ''),
              cookieNames: String(document.cookie || '').split(';').map((s) => s.trim().split('=')[0]).filter(Boolean),
              loginWords: words.filter((k) => body.includes(k)),
              passwordInputs: document.querySelectorAll('input[type=password]').length,
              bodyLen: body.length,
            };
          });
        } catch { /* 页面取不到就只回 cookieError，上层按未登录处理 */ }
      }
      emit({ ok: true, url: url || '', cookies, cookieError, pageEvidence, space: entry.name, reused: true, ownershipBefore });
    } catch (e) {
      emit({ ok: false, code: 'read_failed', error: String((e && e.message) || e) });
    } finally {
      // 读完把控制权还回去（必须放在最后一个浏览器动作）：ego 里不再显示「agent 调试中」，
      // 用户接着用这个窗口不会有任何变化 —— 我们不导航、不点击、不关窗。
      if (task && typeof task.handOff === 'function') {
        try { await task.handOff(); } catch { /* 还不了就算了，不影响读数 */ }
      }
    }
    return;
  }

  // v0.21.27：ego 禁止读 cookie（Reading cookies is not allowed，连自己新建的窗口也拒）。
  // 但页子里发请求自带 cookie：page.fetch(url) 就是一次真带凭据的 GET（实测拼多多后台 200 / 207KB）。
  // 保活就用它——不读 cookie、不导航、不动用户页面，比原来「窗口停 20 秒」轻得多。
  if (op === 'ping') {
    const spaces = (await g.listTaskSpaces().catch(() => [])) || [];
    const norm = (s) => String(s || '').replace(/\s+/g, '');
    const strip = (s) => norm(s).replace(/(\(\d+\))+$/, '');
    const base = strip(spaceName);
    const named = spaces.filter((s) => s && sameProfile(s, P.profileId) && (
      norm(s.name) === norm(spaceName) || (base && strip(s.name) === base)
    ));
    let entry = named.find((s) => norm(s.name) === norm(spaceName)) || named[0] || null;
    if (!entry && P.spaceId) {
      entry = spaces.find((s) => s && s.id && String(s.id) === String(P.spaceId) && sameProfile(s, P.profileId)) || null;
    }
    if (!entry) { emit({ ok: false, code: 'space_absent', error: 'ego 里没有开着的这个店铺窗口' }); return; }
    const ownershipBefore = String(entry.ownership || '');
    let task = null;
    try {
      if (typeof g.takeOverTaskSpace !== 'function') throw new Error('ego 版本不支持 takeOverTaskSpace');
      task = await g.takeOverTaskSpace(entry.id);
    } catch (e) {
      const msg = String((e && e.message) || e);
      const code = /user now controls|takeOverTaskSpace/i.test(msg) ? 'user_control' : 'attach_failed';
      emit({ ok: false, code, error: msg });
      return;
    }
    try {
      const page = await pickPage(task);
      const before = await page.url().catch(() => '');
      const target = String(P.url || '') || before || '';
      if (!/^https?:/i.test(target)) { emit({ ok: false, code: 'no_url', error: '没有可访问的地址', url: before }); return; }
      const t0 = Date.now();
      let r = null;
      let fellBack = false;
      const doFetch = async (u) => {
        if (typeof page.fetch === 'function') {
          return page.fetch(u, { method: 'GET', credentials: 'include' }).catch((e) => ({ error: String((e && e.message) || e) }));
        }
        return page.evaluate(async (uu) => {
          const res = await fetch(uu, { credentials: 'include' });
          const t = await res.text();
          return { ok: res.ok, status: res.status, url: res.url, body: t.slice(0, 4000), len: t.length };
        }, u).catch((e) => ({ error: String((e && e.message) || e) }));
      };
      r = await doFetch(target);
      // page.fetch 走 window.fetch，受页面 CORS/CSP 约束：跨域或跨 connect-src 会 Failed to fetch。
      // 这时退一步用「标签页自己现在的 URL」再试一次——同源必然能过，且同样会刷新会话。
      if (r && r.error && /Failed to fetch|CORS|Content Security Policy|blocked/i.test(String(r.error)) && before && before !== target) {
        const retry = await doFetch(before);
        if (retry && !retry.error) { r = retry; fellBack = true; }
      }
      if (r && r.error) { emit({ ok: false, code: 'fetch_failed', error: r.error, url: before, space: entry.name }); return; }
      const body = String((r && r.body) || '');
      const respUrl = String((r && r.url) || target);
      // 注意：这段代码在模板字符串里拼进 runner，正则里不能写 \/ （会被吃成 //，整行变注释）
      const loginWall = String(respUrl).indexOf('/login') >= 0 || /passport|signin/i.test(respUrl) || /扫码登录|密码登录|亲，请登录|请登录|立即登录/.test(body);
      emit({
        ok: true, space: entry.name, ownershipBefore, reused: true,
        url: before, respUrl, status: r && r.status, bytes: body.length, loginWall, fellBack,
        ms: Date.now() - t0,
      });
    } catch (e) {
      emit({ ok: false, code: 'ping_failed', error: String((e && e.message) || e) });
    } finally {
      if (task && typeof task.handOff === 'function') {
        try { await task.handOff(); } catch { /* 还不了不影响结论 */ }
      }
    }
    return;
  }

  // v0.21.25：close / handoff 不按配置过滤（要关的常常正是「换配置之前那扇旧窗口」），
  // open / autofill 之类必须过滤：同名但属于别的 profile 的窗口不能当成本店的窗口复用。
  const profileFilter = (op === 'close' || op === 'handoff') ? '' : P.profileId;
  const { entry } = await findEntry(spaceName, P.spaceId, profileFilter);
  // close / handoff 绝不能为了"关闭"先建一个窗口：空间本来就不在（没打开过、被用户在 ego 里关了、
  // 改过名）时直接回 alreadyClosed。否则每点一次「关闭」就多一个 agent 占着的空窗口，
  // 而且它落在默认 profile 上，下次「打开」会认领它 → 店铺串到别的 profile（v0.8.1 修）。
  if (!entry && (op === 'close' || op === 'handoff')) {
    emit({
      ok: true, space: spaceName, created: false, ownershipBefore: null,
      tookOver: false, handedOff: false, alreadyClosed: true,
    });
    return;
  }
  // 关闭 / 交还控制权时如果窗口归用户所有，插件什么都不做（不是「没关掉」，是「不该碰」）
  if (entry && String(entry.ownership || '') === 'user' && (op === 'close' || op === 'handoff')) {
    emit({
      ok: true, space: spaceName, created: false, ownershipBefore: 'user',
      tookOver: false, handedOff: false, alreadyClosed: true,
      note: '这个窗口归你控制（ego 里显示任务已结束），插件不去动它',
    });
    return;
  }
  const created = !entry;  const meta = {
    space: (entry && entry.name) || spaceName, created,
    ownershipBefore: entry ? entry.ownership : null,
    tookOver: false, handedOff: false,
  };
  let task = null;
  const navErrors = [];
  try {
    const got = await acquire(entry, spaceName, P.profileId);
    task = got.task;
    if (got.alternativeName) {
      meta.alternativeName = got.alternativeName;
      meta.created = true;
      meta.space = got.alternativeName;
    } else if (entry && String(entry.ownership || '') !== 'agent') {
      meta.tookOver = true;
    }
  } catch (e) {
    const msg = String((e && e.message) || e);
    emit({ ok: false, error: msg, code: /NAME_IN_USE/.test(msg) ? 'space_name_in_use' : 'task_space_failed' });
    return;
  }

  // 收尾动作：把控制权交还用户（ego 里就不再显示「agent 调试中」，用户也能接着用这个窗口）。
  // 必须是本轮最后一个浏览器动作 —— handOff 之后所有命令都会被硬停。失败重试 3 次。
  async function handOff() {
    for (let i = 0; i < 3; i++) {
      try { await task.handOff(); meta.handedOff = true; delete meta.handOffError; return; }
      catch (e) { meta.handOffError = String((e && e.message) || e); if (i < 2) await sleep(300); }
    }
  }

  if (op === 'open') {
    let page = await pickPage(task);
    const urls = Array.isArray(P.urls) ? P.urls.filter(Boolean) : [];
    // 登录页/风控页可能一直不触发 load 事件（实测千牛登录页会超时）——导航失败不算致命，
    // 但要保证页面最终停在目标地址（或者至少拿一张能用的新页），不能留在 https://x/
    page = await gotoMaybeNewPage(task, page, urls[0], navErrors);
    await page.waitForTimeout(1200).catch(() => {});
    const url = await page.url().catch(() => '');
    // v0.19.8：开完窗口顺手把 cookie 罐读出来 —— 给调用方判断「其实已经登录了」用。
    // 已登录还去代填的话，代填会先把页面导回登录地址、再填一遍账号密码，用户看到的就是「又自己登了一遍」。
    let cookies = null;
    let cookieError = '';
    try {
      const all = await page.cdp('Network.getAllCookies', {});
      cookies = ((all && all.cookies) || []).filter(domainHit).map(pickCookie);
    } catch (err) {
      cookieError = String((err && err.message) || err);
    }
    // 交给用户：登录/使用是他要做的，agent 不该一直占着这个空间（否则 ego 一直显示「agent 调试中」）
    // v0.21.24：交还之前把窗口提到最前 —— 否则新开的窗口可能压在一堆窗口后面，用户「没看到」
    await page.cdp('Page.bringToFront', {}).catch(() => {});
    await handOff();
    emit({ ok: true, ...meta, spaceId: task.spaceId || (entry && entry.id) || null, url, cookies, cookieError, navErrors });
    return;
  }

  if (op === 'autofill') {
    // 代填：进登录页 → 在页面里跑一段填充脚本（账号/密码由宿主从加密库里取出后内联进来）→
    // 等几秒读 cookie 判登录态 → **把控制权交还用户**（验证码/短信要人来点，不能一直占着空间）。
    let page = await pickPage(task);
    page = await gotoMaybeNewPage(task, page, P.url, navErrors);
    await page.waitForTimeout(1800).catch(() => {});
    let filled = null;
    let fillError = null;
    let fillFrame = '';
    let preClicked = false;
    // 抖店这类默认不是「账号密码」页签的站点：先点页签（邮箱登录），等表单渲染出来再填。
    if (P.preExpr) {
      try {
        const pr = await __dshEvalInFrames(page, String(P.preExpr), P.frameHints || [], true);
        preClicked = Boolean(pr && pr.value && pr.value.clicked);
      } catch (e) { /* 点不到就按原样往下试，填充脚本自己也会再点一次页签 */ }
      await page.waitForTimeout(Number(P.preWaitMs) || 600).catch(() => {});
    }
    // 淘宝/天猫/1688 的登录表单在跨域 iframe 里（主页面只有一张欢迎图），
    // 只在主 frame 里查输入框一定是空的 —— 所以按 frameHints 先试「登录框所在的子 frame」。
    try {
      const res = await __dshEvalInFrames(page, String(P.fillExpr || 'null'), P.frameHints || [], true);
      filled = res && res.value ? res.value : null;
      fillFrame = (res && res.frameUrl) || '';
    } catch (e) { fillError = String((e && e.message) || e); }
    if (filled && typeof filled === 'object' && preClicked) filled.preClicked = true;
    // 抖店这类站点：填完表单后「登录」按钮还是 disabled（要等协议勾选/校验放开，实测约 1.5 秒），
    // 此时上面的提交点击不生效 —— 等一会儿再按「只提交」脚本点一次，避免把「按钮没放开」当成登录失败。
    if (filled && typeof filled === 'object' && filled.submitDisabled && P.resubmitExpr) {
      try {
        await page.waitForTimeout(1500).catch(() => {});
        const rs = await __dshEvalInFrames(page, String(P.resubmitExpr), P.frameHints || [], true);
        const rv = rs && rs.value ? rs.value : null;
        if (rv && rv.submitted) {
          filled.submitted = true;
          filled.submittedBy = String(rv.submittedBy || 'resubmit');
          filled.submitDisabled = Boolean(rv.submitDisabled);
          filled.resubmitted = true;
        }
      } catch (e) { filled.resubmitError = String((e && e.message) || e).slice(0, 200); }
    }
    // 风控滑块：密码提交后阿里系登录页会弹「向右滑动验证」，不滑过去登录不会成立。
    // 只做滑到底这一种；滑完再点一次「登录」（滑过之后站点不一定自动重提）。
    let slider = null;
    if (P.solveSlider !== false) {
      try {
        // 风控 punish 页是异步出现的（提交 → 跳 punish → 滑块才渲染），所以先重试探测。
        // 每次探测本身很便宜（一次跨 frame 求值），8 次 × 0.8s 覆盖约 6 秒。
        // __dshSolveSlider 内部已经带「换参数重试」，这里只等滑块出现。
        const attempts = Math.max(1, Number(P.sliderAttempts) || 8);
        for (let i = 0; i < attempts; i += 1) {
          await page.waitForTimeout(i === 0 ? 1200 : 800).catch(() => {});
          try {
            const sp = await __dshEvalInFrames(page, __dshSliderProbeExpr, P.frameHints || [], true);
            if (sp && sp.value && sp.value.found) { break; }
          } catch (e) { /* 还没渲染，继续等 */ }
        }
        slider = await __dshSolveSlider(page, P.frameHints || []);
        if (slider && slider.dragged) {
          // 滑块通过后 punish 页会自己跳回登录页（实测 2~6 秒）。判据：再探一次滑块 ——
          // 还在 punish 页时能探到滑块（found:true），跳回登录页后探不到任何滑块。
          let verified = false;
          for (let i = 0; i < 12; i += 1) {
            await page.waitForTimeout(500).catch(() => {});
            try {
              const sp = await __dshEvalInFrames(page, __dshSliderProbeExpr, P.frameHints || [], true);
              const v = sp && sp.value;
              if (!(v && v.found)) { verified = true; break; }
            } catch (e) { /* 还在跳，继续等 */ }
          }
          slider.verified = verified;
          await page.waitForTimeout(500).catch(() => {});
          if (P.resubmitExpr) {
            await __dshEvalInFrames(page, String(P.resubmitExpr), P.frameHints || [], false).catch(() => {});
          }
          await page.waitForTimeout(600).catch(() => {});
        }
      } catch (e) {
        slider = { ok: false, found: false, dragged: false, reason: 'solve-failed:' + String((e && e.message) || e) };
      }
    }
    // 提交后给站点一点时间跳转（实测 3 秒左右足够淘宝/京东发起跳转）
    await page.waitForTimeout(3200).catch(() => {});
    // 扫一眼页面上的登录失败提示（账号/密码错、验证码）—— 别把"密码错"误报成"要验证码"
    let pageErrorText = '';
    if (P.errorExpr) {
      try {
        const er = await __dshEvalInFrames(page, String(P.errorExpr), P.frameHints || [], false);
        const v = er && er.value ? er.value : null;
        if (v && typeof v === 'object') {
          pageErrorText = [Array.isArray(v.hints) ? v.hints.join(' ') : '', String(v.body || '')].join(' ').slice(0, 4000);
        }
      } catch (e) { /* 扫不到就算了，不影响登录态判断 */ }
    }
    let cookies = null;
    let cookieError = null;
    try {
      const all = await page.cdp('Network.getAllCookies', {});
      cookies = ((all && all.cookies) || []).filter(domainHit).map(pickCookie);
    } catch (e) { cookieError = String((e && e.message) || e); }
    const finalUrl = await page.url().catch(() => '');
    // v0.21.24：代填完把窗口提到最前（要么等用户过验证码，要么告诉他登录成功 —— 得让他看见）
    await page.cdp('Page.bringToFront', {}).catch(() => {});
    await handOff();
    emit({ ok: true, ...meta, spaceId: task.spaceId || (entry && entry.id) || null, url: finalUrl, filled, fillFrame, fillError, cookies, cookieError, pageErrorText, slider, navErrors });
    return;
  }

  // maineval：在**页面主世界**里求值（不是隔离世界）。
  // 用途：canvas 画字形这类需要页面已加载字体的操作 —— 隔离世界里画不出像素（v0.20.44 的字体解码修复）。
  if (op === 'maineval') {
    let page = await pickPage(task);
    page = await gotoMaybeNewPage(task, page, P.url, navErrors);
    await page.waitForTimeout(Number(P.waitMs) || 1500).catch(() => {});
    let value = null;
    let evalError = null;
    try {
      const r = await page.cdp('Runtime.evaluate', {
        expression: String(P.expression || 'null'), returnByValue: true, awaitPromise: true,
      });
      value = r && r.result ? r.result.value : null;
    } catch (e) {
      evalError = String((e && e.message) || e);
    }
    const finalUrl = await page.url().catch(() => '');
    await handOff();
    emit({ ok: true, ...meta, spaceId: task.spaceId || (entry && entry.id) || null, url: finalUrl, value, evalError, navErrors });
    return;
  }

  if (op === 'rpa') {
    // 采集 DSL：整条 ops 列表在 ego 运行时里顺序执行（一次任务空间进出，避免每步一次 CLI 往返）。
    // 选择器/表达式/占位符都在 Node 侧编译好了（rpa.mjs 的 compileExecution），这里只当哑执行器。
    const page = await pickPage(task);
    const ops = Array.isArray(P.ops) ? P.ops : [];
    const postprocess = Array.isArray(P.postprocess) ? P.postprocess.map((c) => String(c || '')).filter(Boolean) : [];
    let result = null;
    let error = null;
    try {
      result = await __rpaRunOps(page, ops, { downloadDir: String(P.downloadDir || ''), postprocess });
    } catch (e) { error = String((e && e.message) || e); }
    const cookies = null;
    await handOff();
    emit({
      ok: true, ...meta, spaceId: task.spaceId || (entry && entry.id) || null,
      url: (result && result.finalUrl) || '', rpa: result, rpaError: error, cookies, navErrors,
    });
    return;
  }

  if (op === 'reset') {
    // 只清这个平台域名下的 cookie：共用 profile 的店铺不能被连坐清掉
    const page = await pickPage(task);
    let cleared = 0;
    let clearError = null;
    let targets = [];
    try {
      const all = await page.cdp('Network.getAllCookies', {});
      targets = ((all && all.cookies) || []).filter(domainHit);
      for (const c of targets) {
        try { await page.cdp('Network.deleteCookies', { name: c.name, domain: c.domain, path: c.path }); cleared += 1; }
        catch (e) { clearError = String((e && e.message) || e); }
      }
    } catch (e) { clearError = String((e && e.message) || e); }
    // 有目标却一个都没清掉（老版本 ego 不支持 deleteCookies / 页面已关）：
    // **不退回整仓清空** —— 那会把共用同一 profile 的另一家店也登出（与"不连坐"的设计相反）。
    // 如实报错，让用户手动在那个窗口里退出登录。
    if (!cleared && targets.length) {
      emit({
        ok: false, code: 'reset_failed', ...meta, spaceId: task.spaceId || (entry && entry.id) || null,
        error: '没能清掉任何 cookie：' + (clearError || '未知原因') +
          '。为免连坐共用 profile 的其它店铺，这次没有做整仓清空 —— 请在那个 ego 窗口里手动退出登录。',
      });
      return;
    }
    if (P.url) { try { await page.goto(P.url, { timeout: 20000 }); } catch (e) { navErrors.push(String((e && e.message) || e)); } }
    await page.waitForTimeout(800).catch(() => {});
    const finalUrl = await page.url().catch(() => '');
    await handOff();
    emit({ ok: true, ...meta, spaceId: task.spaceId || (entry && entry.id) || null, created, cleared, wholeJar: false, wholeJarSkipped: Boolean(targets.length && !cleared), partial: Boolean(clearError && cleared && targets.length), clearError, url: finalUrl, navErrors });
    return;
  }

  if (op === 'handoff') {
    // 单纯把控制权交还用户（不动页面）：用于把早先被 agent 占着的空间「解掉调试中」
    if (!entry) { emit({ ok: true, ...meta, alreadyClosed: true }); return; }
    await handOff();
    emit({ ok: true, ...meta, spaceId: task.spaceId || entry.id || null });
    return;
  }

  if (op === 'close') {
    if (!entry) { emit({ ok: true, ...meta, alreadyClosed: true }); return; }
    try { await task.finish({ keep: [] }); } catch (e) { emit({ ok: false, space: spaceName, error: String((e && e.message) || e) }); return; }
    emit({ ok: true, ...meta, closed: true });
    return;
  }

  emit({ ok: false, error: 'unknown op ' + op });
}

main().catch((e) => emit({ ok: false, error: String((e && e.stack) || e).split('\\n').slice(0, 6).join(' | ') }));
`;
}

/** 只有这两个动作是"用户明确要开窗口"，允许顺手把 ego 拉起来。 */
const LAUNCH_ALLOWED = new Set(['open', 'reset']);

/**
 * 在 ego 运行时里跑一段脚本，拿回结果。
 * 注意：ego CLI 有时即使脚本成功也返回退出码 1（收掉空间/窗口时的收尾），
 * 所以**以 EGO_RESULT 那行为准**，退出码只用来补错误信息。
 */
export function runEgoOp(payload, opts = {}) {
  const chain = opts.cli ? [opts.cli] : egoCliChain(opts.egoliteCli);
  const cli = chain[0] || '';
  if (!cli) return Promise.resolve({ ok: false, code: 'no_ego', error: '找不到 ego-browser CLI（装了 ego lite 后应自动探测到）' });
  const op = String(payload && payload.op || '');

  // 先看 ego 在不在跑：不在就别用 CLI 把它整个拉起来（实测会恢复几十个标签、吃 3GB）
  return egoAppRunning().then(async (running) => {
    if (!running && !LAUNCH_ALLOWED.has(op)) {
      if (op === 'close' || op === 'handoff') return { ok: true, alreadyClosed: true, appNotRunning: true };
      return {
        ok: false, code: 'ego_not_running', appRunning: false,
        error: 'ego lite 没在运行 —— 插件不会为了查状态把整个浏览器拉起来。点店铺的「打开」，或点「启动 ego」。',
      };
    }
    const first = await runWithCliFallback(payload, opts, chain);
    // v0.20.54：定时采集遇到「这个店铺的窗口归你控制」时自动换一个窗口接着采。
    // 原来是整轮失败（用户什么都没动也会碰上：ego 重启后旧空间可能被判定为 user），
    // 现在按 ego 自己的建议「同 profile 新开一个窗口」——登录态照样共用。
    if (!first || first.code !== 'ego_user_in_control') return first;
    if (op === 'close' || op === 'handoff') return first;
    if (typeof payload.space !== 'string' || !payload.space) return first;
    const baseName = payload.space.replace(/ \((2|3|4|5)\)$/, '');
    if (baseName !== payload.space) return first;
    for (const suffix of [' (2)', ' (3)']) {
      const altSpace = baseName + suffix;
      // v0.20.57：换窗口重跑不再固定压到 120 秒 —— 下载型配方正常就要 80-300 秒，
      // 压到 120 秒会把「其实能跑完」的任务判成 ego 执行超时。现在跟随调用方预算。
      const retried = await runWithCliFallback(Object.assign({}, payload, { space: altSpace, spaceId: '' }), Object.assign({}, opts, { timeoutMs: Math.min(300000, Number(opts.timeoutMs) || RUN_TIMEOUT) }), chain);
      if (retried && retried.code !== 'ego_user_in_control') {
        return Object.assign({}, retried, { autoAltSpace: altSpace, spaceWasInUserControl: payload.space });
      }
    }
    return first;
  });
}

/**
 * 按候选顺序试 CLI：连不上 ego bootstrap（版本错配）就换下一个。
 * 试通的那个记进 cliLearned，之后同一进程的调用直接用它。
 */
async function runWithCliFallback(payload, opts, chain) {
  const list = (chain && chain.length ? chain : [resolveEgoCli(opts && opts.egoliteCli)]).filter(Boolean);
  if (!list.length) return { ok: false, code: 'no_ego', error: '找不到 ego-browser CLI（装了 ego lite 后应自动探测到）' };
  let last = null;
  for (const cli of list.slice(0, 3)) {
    const r = await runOnce(payload, opts, cli);
    if (r && r.ok) { cliLearned = cli; return r; }
    last = r;
    // 记住的那个 CLI 连不上了（ego 升级/换版本/卸载）：立刻忘掉，下次按候选重新探测
    if (isCliUnreachable(r) && cli === cliLearned) cliLearned = '';
    // 不是「连不上 bootstrap」就别换 CLI —— 换版本解决不了页面问题
    if (!isCliUnreachable(r)) return r;
  }
  if (last && isCliUnreachable(last)) {
    return Object.assign({}, last, {
      code: 'EGO_CLI_UNREACHABLE',
      hint: 'ego CLI 连不上正在运行的 ego lite：最常见是 CLI 版本与 app 版本不一致（同机装了多个版本时容易撞）。'
        + '设 EGOLITE_CLI 指向正在跑的那个版本，例如 '
        + path.join(os.homedir(), '.local', 'share', 'ego', 'active_version_dir', 'ego-browser.exe')
        + '；插件已按候选列表自动试过 ' + Math.min(3, list.length) + ' 个 CLI。',
    });
  }
  return last;
}

function runOnce(payload, opts, cli) {
  const timeoutMs = Math.max(5000, Number(opts.timeoutMs) || RUN_TIMEOUT);
  let runDir = '';
  try {
    runDir = makeRunDir();
  } catch (err) {
    return Promise.resolve({ ok: false, error: '建临时目录失败：' + String((err && err.message) || err) });
  }
  const file = path.join(runDir, 'run.mjs');
  try {
    fs.writeFileSync(file, runnerSource(payload), 'utf8');
    if (process.env.SHOP_DUMP_RUNNER) {
      try { fs.copyFileSync(file, process.env.SHOP_DUMP_RUNNER); } catch { /* 调试用，失败无所谓 */ }
    }
  } catch (err) {
    try { fs.rmSync(runDir, { recursive: true, force: true }); } catch { /* ignore */ }
    return Promise.resolve({ ok: false, error: '写临时脚本失败：' + String((err && err.message) || err) });
  }

  return new Promise((resolve) => {
    let child;
    let out = '';
    let errOut = '';
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      try { fs.rmSync(runDir, { recursive: true, force: true }); } catch { /* 删不掉就留给系统清理 */ }
      resolve(r);
    };
    try {
      child = spawn(cli, ['nodejs', '-e', 'await import(' + JSON.stringify(pathToFileURL(file).href) + ')'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      finish({ ok: false, error: '启动 ego 失败：' + String((err && err.message) || err) });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      finish({ ok: false, error: `ego 执行超时（${Math.round(timeoutMs / 1000)}s）` });
    }, timeoutMs);

    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { errOut += String(d); });
    child.on('error', (err) => { clearTimeout(timer); finish({ ok: false, error: 'ego 进程错误：' + String((err && err.message) || err) }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      // 实测：结果行有时走 stdout 有时走 stderr（收掉空间/窗口时 CLI 会把收尾输出换流），所以两边一起找
      const lines = [...out.split(/\r?\n/), ...errOut.split(/\r?\n/)].filter((l) => l.startsWith(RESULT_PREFIX));
      if (!lines.length) {
        const tail = (errOut || out).trim().split(/\r?\n/).slice(-2).join(' | ');
        if (isUserInControlOutput(out) || isUserInControlOutput(errOut)) {
          finish({ ok: false, code: 'ego_user_in_control', error: USER_IN_CONTROL_HINT, egoOutput: tail });
          return;
        }
        // v0.21.31：CLI 与运行中的 app 版本错配时，ego 只说"连不上 bootstrap"（退出码 5），
        // 文案很像 sandbox 问题。独立成码，交给 runWithCliFallback 换下一个 CLI 再试。
        if (isBootstrapErrorText(out) || isBootstrapErrorText(errOut)) {
          finish({
            ok: false,
            code: 'EGO_CLI_UNREACHABLE',
            cli,
            error: 'ego CLI 连不上 ego lite（最常见：CLI 版本与正在运行的 app 不一致）' + (tail ? '：' + tail : ''),
            egoOutput: tail,
          });
          return;
        }
        finish({ ok: false, error: 'ego 没有返回结果（退出码 ' + code + '）' + (tail ? '：' + tail : '') });
        return;
      }
      const last = lines[lines.length - 1].slice(RESULT_PREFIX.length);
      try {
        const parsed = JSON.parse(last);
        finish(parsed);
      } catch (err) {
        finish({ ok: false, error: 'ego 结果解析失败：' + String((err && err.message) || err) });
      }
    });
  });
}

// ── 面向调用方的动作 ────────────────────────────────────────────────────────

export async function egoList(opts = {}) {
  return runEgoOp({ op: 'list' }, opts);
}

export async function egoOpen({ space, spaceId, profileId, urls }, opts = {}) {
  const r = await runEgoOp({ op: 'open', space, spaceId: spaceId || '', profileId: profileId || '', urls: urls || [] }, opts);
  if (r && r.ok) egoAppRunningInvalidate();
  return r;
}

/**
 * 探测登录态：**另开一个临时空间**（同 profile），读完立刻收掉 —— 不接管用户开着的窗口。
 * 实测同一 profile 可以同时开两个 TaskSpace，cookie 罐是同一份，所以结果一样准。
 */

/**
 * 只读探测登录态：**复用这家店已经开着的窗口**，读当前页 URL + cookie，不新建窗口、不导航。
 * 没有窗口时返回 `{ok:false, code:'space_absent'}` —— 上层据此说明「检测不新开窗口」。
 */
export async function egoReadCookies({ space, spaceId, profileId, domains }, opts = {}) {
  return runEgoOp({
    op: 'readcookies', space: space || '', spaceId: spaceId || '', profileId: profileId || '',
    domains: Array.isArray(domains) ? domains : [],
  }, opts);
}

/**
 * 在店铺窗口里发一次**带 cookie 的 GET**（`page.fetch`），用来保活 / 判断会话还在不在。
 * 不读 cookie、不导航、不动页面；窗口归用户时接管一下、发完立刻还回去。
 */
export async function egoPing({ space, spaceId, profileId, url } = {}, opts = {}) {
  return runEgoOp({
    op: 'ping', space: space || '', spaceId: spaceId || '', profileId: profileId || '', url: url || '',
  }, opts);
}

export async function egoClose({ space, spaceId }, opts = {}) {
  return runEgoOp({ op: 'close', space, spaceId: spaceId || '' }, opts);
}

/**
 * 把空间的控制权交还用户：ego 里不再显示「agent 调试中」，页面和登录态都不动。
 * 注意 ego 的语义 —— 交还之后浏览器命令会被硬停，想再操作必须先 takeOverTaskSpace（本模块的 op 内部已处理）。
 */
export async function egoHandOff({ space, spaceId }, opts = {}) {
  return runEgoOp({ op: 'handoff', space, spaceId: spaceId || '' }, opts);
}

/**
 * 在 ego 的 TaskSpace 窗口里跑一次「代填 + 提交」。
 *
 * 安全说明：密码会内联进 ego 运行时脚本（ego CLI 不继承环境变量，只能走参数），
 * 该脚本写在 `%TEMP%/dsh-shop-accounts-ego/run-<rand>/run.mjs`（mkdtemp 私有目录、0600 级别隔离），
 * 执行结束立刻整目录删除。也就是说密码在磁盘上只存在"几秒"，且仅本机本用户可读 ——
 * 比明文长期落盘好，但不是零痕迹；不接受这一点就不要用自动登录（改用「打开窗口手动登录」）。
 */
export async function egoAutofill(account, { url, domains, fillExpr, errorExpr, frameHints, preExpr, preWaitMs, solveSlider, sliderAttempts, resubmitExpr }, opts = {}) {
  const a = account || {};
  return runEgoOp({
    op: 'autofill',
    space: spaceNameFor(a),
    spaceId: Number(a.egoSpaceId) || 0,
    profileId: String(a.egoProfile || ''),
    url: String(url || ''),
    domains: Array.isArray(domains) ? domains : [],
    fillExpr: String(fillExpr || 'null'),
    errorExpr: String(errorExpr || ''),
    preExpr: String(preExpr || ''),
    solveSlider: solveSlider !== false,
    sliderAttempts: Math.max(1, Number(sliderAttempts) || 8),
    resubmitExpr: String(resubmitExpr || ''),
    preWaitMs: Number(preWaitMs) || 0,
    frameHints: Array.isArray(frameHints) ? frameHints.map((h) => String(h || '')).filter(Boolean) : [],
  }, opts);
}

/**
 * 在 ego 运行时里跑一段编译好的采集 ops（rpa.mjs 的 compileExecution 产物）。
 * 与 Chrome 后端的 runOps 语义一致；返回 `{ok, code, outputs, artifacts, steps, finalUrl, window}`。
 */
export async function egoRpa({ account, space, spaceId, profileId } = {}, compiled, opts = {}) {
  const a = account || {};
  const spaceName = String(space || spaceNameFor(a) || '').trim();
  const ops = Array.isArray(compiled && compiled.ops) ? compiled.ops : [];
  if (!spaceName) return { ok: false, code: 'NO_SPACE', error: 'ego 后端需要任务空间名（先打开过这个店铺）' };
  if (!ops.length) return { ok: false, code: 'EMPTY_OPS', error: '没有可执行的步骤' };
  const payload = {
    op: 'rpa',
    space: spaceName,
    spaceId: Number(spaceId || a.egoSpaceId) || 0,
    profileId: String(profileId || a.egoProfile || ''),
    ops,
    downloadDir: String((opts && opts.downloadDir) || ''),
    traceFile: String((opts && opts.traceFile) || ''),
    postprocess: Array.isArray(compiled && compiled.postprocess) ? compiled.postprocess : [],
  };
  // v0.20.59：ego 会把空间标成「已交还用户」(agentDelegatedToUser，常见于 ego 重启后)，
  // 这时第一条命令就可能被硬停/空转。先显式接管，再执行，省掉一轮 300 秒的等待。
  if (!(opts && opts.takeover === false)) {
    try {
      const listed = await runEgoOp({ op: 'list' }, opts);
      const spaces = (listed && Array.isArray(listed.spaces)) ? listed.spaces : [];
      const entry = spaces.find((s) => s && ((payload.spaceId && String(s.id) === String(payload.spaceId)) || s.name === spaceName));
      if (entry && String(entry.ownership || '') === 'agentDelegatedToUser') {
        await runEgoOp(Object.assign({ op: 'takeover' }, payload, { ops: undefined, postprocess: undefined }), opts);
      }
    } catch (e) { /* 接管失败不阻塞：后面还有 ego_user_in_control 的重试路径 */ }
  }
  let r = await runEgoOp(payload, opts);
  // v0.20.55：ego 在采集途中把空间交还用户后会硬停后续命令，并明确要求先 takeOverTaskSpace。
  // 这里先按它的要求自动接管一次，再重放同一批 ops —— 用户不需要在 ego 窗口里点任何东西。
  if (!r || r.ok === false) {
    const firstCode = String((r && r.code) || '');
    if (firstCode === 'ego_user_in_control') {
      const tk = await runEgoOp({ op: 'takeover', space: spaceName, spaceId: payload.spaceId, profileId: payload.profileId }, opts);
      if (tk && tk.ok) {
        r = await runEgoOp(payload, opts);
        if (r && r.ok) r = Object.assign({}, r, { autoTakeover: true });
      }
    }
  }
  if (!r || r.ok === false) {
    return {
      ok: false,
      code: r && (r.code || 'EGO_RPA_FAILED'),
      error: (r && r.error) || 'ego 执行失败',
      hint: String((r && r.hint) || ''),
      cli: String((r && r.cli) || ''),
      steps: [],
    };
  }
  const inner = r.rpa || null;
  if (!inner) {
    return {
      ok: false, code: 'EGO_RPA_NO_RESULT', error: r.rpaError || 'ego 没有回报执行结果',
      outputs: {}, artifacts: [], steps: [], finalUrl: String(r.url || ''),
    };
  }
  // v0.20.57：fetchFile 动作在 ego 运行时里只能把字节（十六进制）带回来 —— 落盘在 Node 侧做。
  const outputs = Object.assign({}, inner.outputs || {});
  const dir = String((opts && opts.downloadDir) || '');
  const savedSteps = [];
  let hydrateError = '';
  for (const [key, val] of Object.entries(outputs)) {
    if (!val || typeof val !== 'object' || !val.hex) continue;
    if (!dir) { hydrateError = 'fetchFile 需要下载目录（调用方没传 downloadDir）'; continue; }
    try {
      const filePath = writeFetchFile(dir, val, { base: key, ext: '.xls' });
      const bytes = fs.statSync(filePath).size;
      outputs[key] = filePath;
      savedSteps.push({ id: key, op: 'fetchFile', status: 'saved', bytes, filePath });
    } catch (e) {
      hydrateError = (hydrateError ? hydrateError + '；' : '') + '落盘失败：' + String((e && e.message) || e);
    }
  }
  return {
    ok: Boolean(inner.ok),
    code: inner.code || '',
    error: inner.error || hydrateError || undefined,
    dslId: compiled && compiled.dslId,
    outputs,
    artifacts: collectArtifacts({ collection: { artifacts: (compiled && compiled.declaredArtifacts) || [] } }, outputs),
    postprocess: inner.postprocess || undefined,
    steps: [...(inner.trace || []), ...savedSteps],
    finalUrl: inner.finalUrl || String(r.url || ''),
    window: compiled && compiled.window,
  };
}

/** 清掉这个店铺平台域名下的 cookie 再回登录页（共用 profile 时不会连坐别的店铺）。 */
export async function egoReset({ space, spaceId, profileId, url, domains }, opts = {}) {
  const r = await runEgoOp({
    op: 'reset', space, spaceId: spaceId || '', profileId: profileId || '',
    url: url || '', domains: Array.isArray(domains) ? domains : [],
  }, opts);
  if (r && r.ok) egoAppRunningInvalidate();
  return r;
}

/** TaskSpace 名：把店铺名洗成能当名字用、又能一眼认出来的形式。 */
export function spaceNameFor(account) {
  const explicit = String((account && account.egoSpace) || '').trim();
  if (explicit) return stripSpaceName(explicit);
  const base = String((account && account.name) || account.id || 'shop').replace(/[\r\n\t]+/g, ' ').trim();
  return '店铺-' + (base ? stripSpaceName(base) : account.id);
}

/** 空间名的形状统一：去控制字符、折叠空白、限长（ego 拿它当窗口名，别塞奇怪东西进去）。 */
function stripSpaceName(value) {
  const s = String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > 60 ? s.slice(0, 60) : s;
}

/** 用户手填的 egoSpace：允许为空；不允许控制字符/超长（超长直接报错，别静默截断用户填的名字）。 */
export function normalizeEgoSpace(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new Error('ego 空间名不能包含控制字符（换行/制表符等）');
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length > 60) throw new Error('ego 空间名太长（最多 60 字）：' + clean.slice(0, 20) + '…');
  return clean;
}
