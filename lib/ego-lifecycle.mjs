import { accountPlatformOf } from './login-modes.mjs';
import { appendDebug } from './diagnostics.mjs';
import { backendFor, egoAppRunning, egoAppRunningInvalidate, egoClose, egoLaunchApp, egoList, egoOpen, egoProfilesFromDisk, egoReadCookies, egoReset, egoStatus, normalizeEgoProfileId, spaceNameFor } from './ego.mjs';
import { findAccount, loadAccounts, patchAccount } from './accounts.mjs';
import { judgeLogin, normalizeAccountType, platformOf, tokenExpiryOf } from './platforms.mjs';
import { readConfig, setRuntime } from './store.mjs';
import { sleep } from './async-util.mjs';
import { checkPatch } from './identity/login-check.mjs';

// ── ego lite 后端 ───────────────────────────────────────────────────────────
//
// 为什么有这一层：ego lite 天生「多 profile + TaskSpace」，登录态按 profile 隔离，
// 而且窗口对人和 agent 都友好 —— 装了 ego 就优先用它，没有才回退 Chrome
// （配置 `browser: auto|egolite|chrome`，auto = 装了 ego 就用 ego）。
//
// 对应关系：**一个店铺 = 一个 ego profile + 一个 TaskSpace**。
//   · profile 是登录态隔离的单位（相当于 Chrome 的 user-data-dir）；
//   · TaskSpace 是这个店铺的工作窗口（相当于"那个店铺的 Chrome 窗口"），关掉不丢登录态。
// ego 的 SDK 只能「列出/使用」已有 profile，不能新建 —— 所以新增店铺时如果 profile 用完了，
// 会明确报错让用户先在 ego 里建一个（或在设置里换回 Chrome）。

export let egoInfoCache = { at: 0, data: null, pending: null };
export const EGO_INFO_TTL = 30000;
// v0.21.5：读失败的结果不能和成功结果一样缓存 30 秒 —— 一次 CLI 抖动会让「读不到配置」
// 持续半分钟，用户连点几次「打开」都恢复不了。失败只缓存 5 秒，下次就重新问。
export const EGO_INFO_FAIL_TTL = 5000;

export function egoInfoStale() {
  if (!egoInfoCache.at) return true;
  const failed = Boolean(egoInfoCache.data && egoInfoCache.data.profilesOk === false);
  const ttl = failed ? EGO_INFO_FAIL_TTL : EGO_INFO_TTL;
  return Date.now() - egoInfoCache.at > ttl;
}

/** 从 ego 的 `Local State` 读配置列表（CLI 读不到时的兜底；读不到就返回空）。 */
function egoProfilesFromDiskSafe(cfg) {
  try {
    const disk = egoProfilesFromDisk(cfg && cfg.egoliteUserData);
    return disk && Array.isArray(disk.profiles) ? disk.profiles : [];
  } catch { return []; }
}

/**
 * 读 ego 的 profile / TaskSpace 列表（带缓存；一次调用要起一次 ego CLI，别每次轮询都打）。
 * **ego 没在跑的时候绝不去起 CLI** —— 那会把整个浏览器拉起来（实测 5.7s、恢复几十个标签、3GB），
 * 用户明明关掉了 ego，一开面板又冒出来。没开就如实报 `running:false`。
 *
 * v0.21.5：结果里带 `profilesOk` / `profilesSource`，让调用方能区分
 * 「ego 明确说只有这些配置」和「这次没读到配置列表」。CLI 读不到时退回磁盘
 * （`Local State` 的 `profile.info_cache`），与 `GET /ego-profiles` 用同一套事实来源。
 */
export async function refreshEgoInfo(force) {
  if (egoInfoCache.pending) return egoInfoCache.pending;
  const cfg = readConfig();
  const st = egoStatus(cfg);
  if (!st.available) {
    egoInfoCache = { at: Date.now(), data: { available: false, running: false, cli: '', app: '', backend: 'chrome', profiles: [], diskProfiles: [], spaces: [], error: '', profilesOk: false, profilesSource: '', profilesError: '没有可用的 ego lite（找不到 ego-browser CLI）' } };
    return egoInfoCache.data;
  }
  // v0.19.2：用户手动关掉 ego 之后，30 秒的「空间列表」缓存还会说这些空间都在，
  // 界面于是把「浏览器运行中」一直挂着（详情页也就一直显示「关闭浏览器」）。
  // 进程在不在只要一次 tasklist（自带 5 秒缓存），比列空间的那次 ego CLI 便宜得多，所以先问它：
  // 主程序都没了，就立刻把运行中清掉，不用等缓存过期。
  const appRunning = await egoAppRunning().catch(() => true);
  if (!appRunning) {
    egoInfoCache = {
      at: Date.now(),
      data: {
        available: true, running: false, cli: st.cli, app: st.app, backend: backendFor(cfg),
        // 这里不去读磁盘：没在跑的店铺不会被分配，界面要列表时走 /ego-profiles 自己的兜底。
        profiles: [], diskProfiles: [], spaces: [], error: 'ego lite 没在运行',
        profilesOk: false, profilesSource: '', profilesError: 'ego lite 没在运行',
      },
    };
    return egoInfoCache.data;
  }
  if (!force && !egoInfoStale() && egoInfoCache.data) return egoInfoCache.data;
  egoInfoCache.pending = (async () => {
    const r = await egoList({ egoliteCli: cfg.egoliteCli, timeoutMs: 60000 });
    const notRunning = Boolean(r && r.code === 'ego_not_running');
    // 只有「调用成功 且 profiles() 没报错」拿到的列表才是事实；否则退回磁盘，磁盘也没有就如实标不可用。
    const cliProfilesOk = Boolean(r && r.ok !== false && r.profilesOk !== false);
    const cliProfiles = (r && r.profiles) || [];
    // 磁盘上的配置另存一份：用来交叉校验「CLI 这次是不是漏列了」，不参与分配。
    const diskProfiles = egoProfilesFromDiskSafe(cfg);
    let profiles = cliProfiles;
    let profilesSource = cliProfilesOk ? 'ego' : '';
    if (!profiles.length && diskProfiles.length) { profiles = diskProfiles; profilesSource = 'disk'; }
    const data = {
      available: true,
      running: !notRunning,
      cli: st.cli,
      app: st.app,
      backend: backendFor(cfg),
      profiles,
      diskProfiles,
      spaces: (r && r.spaces) || [],
      error: r && r.ok === false ? String(r.error || '') : '',
      profilesOk: cliProfilesOk,
      profilesSource,
      profilesError: cliProfilesOk ? '' : String((r && (r.profilesError || r.error)) || 'ego 没返回配置列表'),
    };
    egoInfoCache = { at: Date.now(), data };
    return data;
  })().finally(() => { egoInfoCache.pending = null; });
  return egoInfoCache.pending;
}

/** 同步拿一份（可能为空）—— 界面渲染用，不阻塞。 */
export function egoInfoSync() {
  if (egoInfoCache.data) return egoInfoCache.data;
  const st = egoStatus(readConfig());
  return { available: st.available, running: false, cli: st.cli, app: st.app, backend: backendFor(readConfig()), profiles: [], diskProfiles: [], spaces: [], error: '', profilesOk: false, profilesSource: '', profilesError: '' };
}

export function egoSpaceName(account) { return spaceNameFor(account); }

/**
 * 这个店铺的空间是不是开着（ego 里真有这个窗口）。
 * 先按名字认；名字被用户改过就按记下来的 id 认（id 为 0 是 ego 里用户自己建的空间，不算）。
 */
export function egoSpaceExists(space, spaceId) {
  const name = String(space || '').trim();
  const spaces = (egoInfoCache.data && egoInfoCache.data.spaces) || [];
  if (name && spaces.some((s) => s && s.name === name)) return true;
  const id = Number(spaceId) || 0;
  if (id > 0) return spaces.some((s) => s && s.id && Number(s.id) === id);
  return false;
}

/**
 * ego 模式下「店铺名 = 空间名」，同名就会落到同一个窗口、登录态串台。
 * 新增/改名时挡过一次（v0.8.0），但 Chrome 模式下可以建同名店、之后再切到 ego，
 * 所以每个 ego 动作前再挡一次（v0.8.3）。
 */
export function assertEgoSpaceUnique(account) {
  const space = spaceNameFor(account);
  const sameSpace = loadAccounts().find((a) => a.id !== account.id && spaceNameFor(a) === space);
  if (sameSpace) {
    throw new Error(
      `有另一个店铺（${sameSpace.name || sameSpace.id}）和「${account.name || account.id}」用了同一个 ego 空间名「${space}」。` +
      'ego 模式下一个空间只能对应一个店铺，请先给其中一个改名，否则两家的登录态会串在一起。',
    );
  }
}

/**
 * 判断账号上记着的 ego 配置现在是什么状态（纯函数，便于单测）。
 *
 * v0.21.5：**「读不到列表」和「列表里确实没有」必须分开** —— 以前空数组也走
 * 「清空绑定 + 重新分配」，一次 CLI 抖动就把用户的绑定悄悄换掉（见 2026-12-03 缺陷报告）。
 * 返回：
 *   · `{ action: 'match', profile }`  —— 还在；profile 是列表里的那一份（id 或唯一同名命中）
 *   · `{ action: 'keep' }`            —— 名字确认还在，但这次列表不可信，别改 id
 *   · `{ action: 'gone' }`            —— **ego 调用成功且返回了非空列表**，里面确实没有
 *   · `{ action: 'unavailable', reason }` —— 列表读不到/读不全/为空/同名多份，不能据此清绑定
 *
 * 磁盘兜底（`profilesSource: 'disk'` / `diskProfiles`）只用来**证明「还在」**，从不授权清空：
 * 清空只认 ego CLI 自己给出的完整列表，而且磁盘上还留着的那份一律视为「本次读取不完整」。
 */
export function judgeEgoProfileBinding({ id = '', name = '', profiles = [], profilesOk = false, profilesSource = '', diskProfiles = [] } = {}) {
  const list = (Array.isArray(profiles) ? profiles : []).filter((p) => p && String(p.id || '').trim());
  const pid = String(id || '').trim();
  const pname = String(name || '').trim();
  if (!pid && !pname) return { action: 'keep' };
  const byId = pid ? list.find((p) => String(p.id) === pid) : null;
  if (byId) return { action: 'match', profile: byId };
  const nameHits = pname ? list.filter((p) => String(p.name || '').trim() === pname) : [];
  if (nameHits.length > 1) {
    return { action: 'unavailable', reason: 'ego 里有多份同名配置「' + pname + '」，没法确认是哪一份' };
  }
  if (nameHits.length === 1) {
    // id 变了但名字还在（ego 重建配置会换编号）：只有这次列表可信时才把新 id 写回账号。
    return profilesOk ? { action: 'match', profile: nameHits[0] } : { action: 'keep' };
  }
  if (!profilesOk) {
    return { action: 'unavailable', reason: String(profilesSource === 'disk' ? 'ego 没返回配置列表' : 'ego 配置列表没读到') };
  }
  // P1 交叉校验：磁盘上还有这份配置、ego 这次却没列出来 → 视为「本次读取不完整」，不清空。
  const diskList = (Array.isArray(diskProfiles) ? diskProfiles : []).filter((p) => p && String(p.id || '').trim());
  const onDisk = (pid && diskList.some((p) => String(p.id) === pid))
    || (pname && diskList.filter((p) => String(p.name || '').trim() === pname).length === 1);
  if (onDisk) {
    return { action: 'unavailable', reason: 'ego 这次返回的列表里没有这份配置，但磁盘上还在，判定为本次读取不完整' };
  }
  if (!list.length) return { action: 'unavailable', reason: 'ego 里一份配置都没有' };
  return { action: 'gone' };
}

/** 读失败时给用户的话：保留绑定，说清楚「不是删了，是这次没读到」。 */
export function egoProfilesUnavailableError({ id = '', name = '', reason = '' } = {}) {
  const label = id ? '（' + id + (name ? ' / ' + name : '') + '）' : '';
  const err = new Error(
    '暂时读不到 ego 的浏览器配置列表，已保留这个店铺原来的绑定' + label +
    (reason ? '：' + reason : '') +
    '。稍后重试一次；如果确认 ego 里删掉了这份配置，再去详情页手动换一份。',
  );
  err.code = 'EGO_PROFILES_UNAVAILABLE';
  return err;
}

/** 按 id 从最近一次读到的配置列表里取名字（写回账号用）。 */
export function egoProfileNameOf(profileId) {
  const id = String(profileId || '');
  const profiles = (egoInfoCache.data && egoInfoCache.data.profiles) || [];
  const hit = profiles.find((p) => p && String(p.id) === id);
  return hit ? String(hit.name || '') : '';
}

/**
 * 这个店铺该用哪个 ego profile。
 *   · 账号上已经记了 → 就用它（用户可以在界面/接口里手动指定）；
 *   · 没记 → 挑一个"没被别的店铺占用"的 profile，写回账号（下次就不再挑）；
 *   · 全被占了 → 找 cookie 域不重叠的店铺共用一个（淘宝/天猫/1688 会打架，拼多多/抖音不会）；
 *   · 都不行 → 明确报错（ego 的 SDK 不能新建 profile，只能人去建）。
 */
function verifyDedicatedProfile(account, info) {
  const id = String(account.egoProfile || '');
  const profile = info?.profiles?.find(p => String(p.id) === id);
  if (!id || !info?.profilesOk || info.profilesSource === 'disk' || !profile || profile.isDefault ||
      id === 'Default' || account.egoProfileName !== profile.name || account.shelfhub.paused)
    throw new Error('店铺暂停或专用配置无法核实，请在 ShelfHub Accounts 确认绑定');
  return id;
}

export async function ensureEgoProfile(account, opts = {}) {
  const explicit = String(account.egoProfile || '').trim();
  const explicitName = String(account.egoProfileName || '').trim();
  // 记着的 profile 不一定还活着：用户在 ego 里删过/重建过 profile，这里就得自愈，
  // 否则那个店铺永远打开失败、还只能去改配置（v0.8.0 修）。
  // `opts.egoInfo`：调用方已经读过一份列表时直接用（批量动作省一次 ego CLI；也便于自检注入）。
  let info = opts.egoInfo || await refreshEgoInfo(explicit ? true : false);
  if (!info || info.available === false) throw new Error('没有可用的 ego lite（找不到 ego-browser CLI）');
  if (info.running === false) {
    // 「打开 / 重置」是用户明确要开窗口的动作，允许顺手把 ego 拉起来（和 ego.mjs 的 LAUNCH_ALLOWED 一致）；
    // 只读动作（检测 / 关闭 / 列状态）绝不拉起浏览器（v0.8.1 修：之前这两个动作到不了白名单，直接报错）。
    if (!opts.launch) {
      throw new Error(String(info.error || 'ego lite 没在运行') + ' —— 先在 ego 里打开它，或点「启动 ego」');
    }
    const started = await ensureEgoApp(readConfig());
    if (started.ok === false) throw new Error(String(started.error || 'ego lite 没在运行') + ' —— 也可以手动打开 ego lite 再试');
    info = await refreshEgoInfo(true);
    if (!info || info.running === false) throw new Error('ego lite 启动了但读不到它的 profile 列表 —— 稍后再试一次');
  }
  const profiles = (info && info.profiles) || [];
  const profilesOk = Boolean(info && info.profilesOk);
  const profilesSource = String((info && info.profilesSource) || '');
  const diskProfiles = (info && info.diskProfiles) || [];
  // v0.21.4：默认配置也允许给店铺用（用户要求去掉这条限制），所以不再「自愈」历史记录，
  // 只在记录的那份配置**确认**不存在时清掉重新分配（v0.21.5：读不到不算确认）。
  if (account.shelfhub?.exclusive) return verifyDedicatedProfile(account, info);
  let replacedFrom = '';
  if (explicit) {
    const judged = judgeEgoProfileBinding({ id: explicit, name: explicitName, profiles, profilesOk, profilesSource, diskProfiles });
    if (judged.action === 'keep') return explicit;
    if (judged.action === 'match' && judged.profile) {
      const nextId = String(judged.profile.id);
      const nextName = String(judged.profile.name || '');
      if (nextId !== explicit || (nextName && nextName !== explicitName)) {
        patchAccount(account.id, { egoProfile: nextId, egoProfileName: nextName });
        account = findAccount(account.id) || account;
        appendDebug('ego-profile-renamed', { account: account.id, from: explicit, to: nextId, egoProfileName: nextName });
      }
      return nextId;
    }
    if (judged.action === 'unavailable') {
      // 优先带上 ego CLI 的原始原因（「连不上 bootstrap」比「列表没读到」有用）
      const reason = String((info && info.profilesError) || judged.reason || '');
      appendDebug('ego-profile-unavailable', { account: account.id, egoProfile: explicit, egoProfileName: explicitName, reason, profilesSource });
      throw egoProfilesUnavailableError({ id: explicit, name: explicitName, reason });
    }
    // gone：ego 明确给了非空列表、里面确实没有这份配置 → 清掉，往下重新分配（并留下可追溯的记录）
    replacedFrom = explicit + (explicitName ? '（' + explicitName + '）' : '');
    appendDebug('ego-profile-gone', {
      account: account.id, egoProfile: explicit, egoProfileName: explicitName,
      profilesSource, profiles: profiles.map((p) => String(p && p.id)),
    });
    patchAccount(account.id, { egoProfile: '', egoProfileName: '', egoSharedProfile: false });
    account = findAccount(account.id) || account;
  }
  if (!profiles.length) {
    if (!profilesOk) {
      const reason = String((info && info.profilesError) || '');
      throw egoProfilesUnavailableError({ reason });
    }
    throw new Error('ego 里还没有任何浏览器 profile —— 先在 ego 窗口里新建一个「用户配置」，再回来打开这个店铺');
  }
  const platform = accountPlatformOf(account) || platformOf(account.platform);
  // 共用规则要按「平台 × 身份」判断：不同平台可以共用一份配置，同平台同身份的第二家店必须分开。
  const others = loadAccounts()
    .filter((a) => a.id !== account.id && String(a.egoProfile || '').trim())
    .map((a) => ({
      id: a.id,
      egoProfile: String(a.egoProfile),
      platform: String(a.platform || ''),
      accountType: String(normalizeAccountType(a.accountType) || 'seller'),
      cookieDomains: (accountPlatformOf(a) || {}).cookieDomains || [],
    }));
  const picked = allocateEgoProfile({
    profiles,
    others,
    platform: String(account.platform || ''),
    accountType: String(normalizeAccountType(account.accountType) || 'seller'),
    cookieDomains: (platform && platform.cookieDomains) || [],
  });
  const changed = String((findAccount(account.id) || {}).egoProfile || '') !== picked.profileId;
  const patch = {
    egoProfile: picked.profileId,
    egoProfileName: String(picked.profileName || ''),
    egoSharedProfile: Boolean(picked.shared),
  };
  // v0.21.5：自动重新分配要可追溯 —— 账号上留一句人话，界面上能看见「原来那份去哪了」。
  if (replacedFrom) {
    patch.egoProfileNote = '原配置「' + replacedFrom + '」在 ego 里已不存在，已自动改为「'
      + picked.profileId + (picked.profileName ? '（' + picked.profileName + '）' : '') + '」';
  }
  // 空间（TaskSpace）是「某个 profile 里的窗口」：ego 的 profileId 只在**新建**空间时生效。
  // profile 换了还沿用旧 spaceId，就会把窗口开回旧配置里去（比如继续用用户自己的浏览器档案）。
  if (changed) patch.egoSpaceId = 0;
  patchAccount(account.id, patch);
  appendDebug('ego-profile-assigned', {
    account: account.id, from: replacedFrom, to: picked.profileId, egoProfileName: picked.profileName || '',
    reason: replacedFrom ? 'gone' : 'unassigned', shared: Boolean(picked.shared), profilesSource,
  });
  return picked.profileId;
}

/**
 * 给一个店铺挑一份 ego profile（纯函数，便于单测）。
 *
 * 规则（v0.18.4，按真实用法改）：
 *  1. 优先用完全空着的「用户配置」，其次才是默认配置（v0.21.4 起默认配置也允许使用，只是排在后面）。
 *  2. 没有空配置时可以共用（不同平台 / 同平台不同身份）；真挤不下才报错。
 *  3. 没有空配置时**可以共用**：不同平台的店铺（抖音 / 千牛 / 拼多多…）共用一份配置、
 *     各自开自己的空间就行；同一平台的**买家与卖家**也能共用。
 *  4. 只有**同一平台 + 同一身份**的第二家店必须分开（cookie 同名同域，挤在一起会互相覆盖）；
 *     真挤不下时如实报错，让用户去 ego 里多建一个「用户配置」。
 *  5. `allowShare: false` 用于自救/调试：只接受完全空着的配置。
 */
export function allocateEgoProfile({ profiles = [], others = [], platform = '', accountType = '', cookieDomains = [], allowShare = true } = {}) {
  const list = (profiles || []).filter((p) => p && String(p.id || '').trim());
  // v0.21.4（按用户要求）：默认配置不再「不给用」，纳入可用池；同等条件下排在「用户配置」后面。
  const own = list;
  const reservedDefault = list.some((p) => p.isDefault);
  const othersList = Array.isArray(others) ? others : [];
  const idOf = (o) => String((o && o.egoProfile) || '');
  // 「同一平台 + 同一身份」才是必须分开的那种：cookie 同名同域，挤在一份配置里会互相覆盖登录态。
  // 不同平台（抖音 / 千牛 / 拼多多…）可以共用一份配置；同一平台的买家与卖家也可以共用。
  const sameIdentity = (o) => String((o && o.platform) || '') === String(platform || '')
    && String((o && o.accountType) || '') === String(accountType || '');
  const rows = own.map((p) => {
    const id = String(p.id);
    const occupants = othersList.filter((o) => idOf(o) === id);
    return {
      id, name: String(p.name || ''), isDefault: Boolean(p.isDefault),
      occupants, conflict: occupants.some(sameIdentity),
    };
  });
  // 同样空闲、同样可共用的前提下，用户配置优先于默认配置。
  const preferUsers = (arr) => arr.filter((r) => !r.isDefault).concat(arr.filter((r) => r.isDefault));
  // 1) 先看有没有完全空着的配置 —— 空配置不与人共登录态，最干净。
  const free = preferUsers(rows.filter((r) => !r.occupants.length));
  if (free.length) return { profileId: free[0].id, shared: false, profileName: free[0].name, reservedDefault };
  // 2) 都有人了：允许共用时，挑一个「现有店主都跟它不冲突」的配置挤进去（配置数才是稀缺的）。
  if (allowShare) {
    const compatible = preferUsers(rows.filter((r) => !r.conflict));
    if (compatible.length) {
      return { profileId: compatible[0].id, shared: true, profileName: compatible[0].name, reservedDefault };
    }
  }
  throw new Error(
    `ego 里没有可用的「用户配置」了：同一平台、同一身份的店铺必须用各自独立的配置（不同平台的店铺可以共用一份）。` +
    `请在 ego 里新建一个「用户配置」再打开这个店铺（现在 ${own.length} 个用户配置、${list.length - own.length} 个默认配置）。`,
  );
}

/**
 * v0.20.61：新建店铺时让用户**自己挑** ego 用户配置。
 *
 * 背景：以前是插件按 allocateEgoProfile 自动分配，用户看不见也不知道店铺落在哪份配置里；
 * 现在把 ego 里真实存在的配置列出来，连「谁在用、会不会撞」一起给人看。
 *
 * 冲突规则与 allocateEgoProfile 一致：**同一平台 + 同一身份**不能共用一份配置
 * （cookie 同名同域会互相覆盖）；不同平台、以及同一平台的买家与卖家可以共用。
 */
export function egoProfileChoices({ profiles = [], accounts = [], platform = '', accountType = '', selfId = '' } = {}) {
  const list = (profiles || []).filter((p) => p && String(p.id || '').trim());
  const others = (accounts || []).filter((a) => a && String(a.id || '') !== String(selfId || ''));
  return list.map((p) => {
    const id = String(p.id);
    const usedBy = others
      .filter((a) => String(a.egoProfile || '').trim() === id)
      .map((a) => ({
        id: String(a.id || ''),
        name: String(a.name || ''),
        platform: String(a.platform || ''),
        accountType: String(a.accountType || 'seller'),
      }));
    const conflict = usedBy.some((u) => u.platform === String(platform || '')
      && u.accountType === String(accountType || ''));
    return { id, name: String(p.name || ''), isDefault: Boolean(p.isDefault), usedBy, conflict };
  });
}

/**
 * 判断用户挑的那份 ego 配置能不能给这个（平台 + 身份）的店铺用（纯函数，便于单测）。
 * 返回 `{ ok: true }` 或 `{ ok: false, code, error }`：
 *   · EGO_PROFILE_UNKNOWN —— ego 里没有这份配置（可能被删了，或者选了别的机器上的名字）
 *   · EGO_PROFILE_DEFAULT —— 默认配置是用户自己的浏览器，永远不分给店铺
 *   · EGO_PROFILE_CONFLICT —— 同一平台、同一身份的另一家店已经占了这份配置
 */
export function judgeEgoProfileChoice({ choices = [], profileId = '', platformLabel = '这个平台' } = {}) {
  const id = String(profileId || '').trim();
  if (!id) return { ok: true };
  const hit = (choices || []).find((c) => String(c.id) === id);
  if (!hit) {
    const names = (choices || []).map((c) => c.name || c.id).filter(Boolean).join('、');
    return { ok: false, code: 'EGO_PROFILE_UNKNOWN', error: 'ego 里找不到这份用户配置：' + id + (names ? ('（现在有：' + names + '）') : '') + '。先在 ego 里确认配置名，或点「刷新」重新读一次。' };
  }
  // v0.21.4：默认配置也允许显式指定（用户明确要求去掉这条限制），
  // 只保留「同一平台 + 同一身份不能共用」这一条硬规则（下面那段）。
  if (hit.conflict) {
    const who = (hit.usedBy || []).map((u) => u.name || u.id).filter(Boolean).join('、');
    return { ok: false, code: 'EGO_PROFILE_CONFLICT', error: '「' + (hit.name || hit.id) + '」已经被「' + String(platformLabel || '这个平台') + '」的同一身份店铺占用了' + (who ? ('（' + who + '）') : '') + '：同一平台同一身份不能用同一份用户配置，换一份或在 ego 里新建一个。' };
  }
  return { ok: true, choice: hit };
}

/**
 * 用户明确要开窗口的动作（打开 / 重置）可以把 ego 主程序拉起来。
 * 只读动作不许调用这里 —— 拉起来会把上次所有窗口一起恢复（实测 5.7s / 30 进程 / 3GB）。
 */
export async function ensureEgoApp(cfg) {
  if (await egoAppRunning().catch(() => true)) return { ok: true, launched: false };
  const r = await egoLaunchApp(cfg && cfg.egoliteApp);
  if (r && r.ok === false) return { ok: false, error: r.error || '启动 ego lite 失败' };
  for (let i = 0; i < 40; i += 1) {
    await sleep(300);
    egoAppRunningInvalidate();
    if (await egoAppRunning().catch(() => true)) return { ok: true, launched: true };
  }
  return { ok: false, error: 'ego lite 启动了但 12 秒内没就绪' };
}

/**
 * v0.21.18：窗口开完回读一次空间列表，拿到**真实**的名字和 id。
 *
 * 为什么要这一步：ego 会在重名时自己编号（「店铺-吸音隔热教授 (2)」），而 task 对象不保证带
 * spaceId，`task.spaceId || entry.id` 就可能落到 null 或者**上一个**空间的 id —— 记错了以后
 * 「检测」按 id 找窗口就会找错店（2026-11-30 那家 pdd 店就记成了 6 = 抖音自检店的窗口）。
 * 名字对不上就一律清 0：宁可下次按名字重认，也别按一个错的 id 去读别人家的窗口。
 */
async function resolveOpenedSpace(name, spaceId, profileId) {
  const want = String(name || '').trim();
  const base = (s) => String(s || '').trim().replace(/(\s*\(\d+\))+$/, '');
  const wantProfile = String(profileId || '');
  const inProfile = (s) => {
    if (!wantProfile) return true;
    const have = String((s && s.profileId) || '');
    return !have || have === wantProfile;
  };
  let spaces = [];
  try {
    const listed = await egoList({});
    spaces = ((listed && listed.spaces) || []).filter(inProfile);
  } catch (e) {
    spaces = [];
  }
  const exact = spaces.find((s) => s && String(s.name || '').trim() === want);
  if (exact) return { name: String(exact.name), id: Number(exact.id) || Number(spaceId) || 0 };
  const sameBase = spaces.filter((s) => s && base(s.name) && base(s.name) === base(want));
  if (sameBase.length) {
    const byId = sameBase.find((s) => Number(spaceId) > 0 && String(s.id) === String(spaceId));
    const pick = byId || sameBase[0];
    return { name: String(pick.name), id: Number(pick.id) || 0 };
  }
  return { name: want, id: 0 };
}

// v0.21.25：换配置后，旧配置里那扇同名窗口要顺手关掉。
// 用户在 ego 里看到「两个吸音隔热教授、一个还在旧配置」会直接问「为什么原 profile 的窗口没关」。
// 只关插件自己管得着的窗口（ownership 以 agent 开头）；归用户的、或者名字对不上的，一律不动。
async function closeStaleProfileWindows(account, profileId, keepName) {
  const base = (s) => String(s || '').trim().replace(/^店铺-/, '').replace(/(\s*\(\d+\))+$/, '').trim();
  const mine = base(keepName);
  if (!mine) return;
  let spaces = [];
  try { spaces = ((await egoList({})).spaces) || []; } catch { return; }
  for (const s of spaces) {
    if (!s) continue;
    if (String(s.name || '') === String(keepName || '')) continue;
    if (base(s.name) !== mine) continue;
    if (String(s.profileId || '') && String(s.profileId) === String(profileId || '')) continue;
    if (!/^agent/.test(String(s.ownership || ''))) continue;
    try {
      await egoClose({ space: String(s.name), spaceId: Number(s.id) || 0 });
      appendDebug('ego-open-close-stale', { id: account.id, space: String(s.name), spaceId: Number(s.id) || 0, wasProfile: String(s.profileId || '') });
    } catch (e) {
      appendDebug('ego-open-close-stale-failed', { id: account.id, space: String(s.name), error: String((e && e.message) || e) });
    }
  }
}

/** 一个店铺跑 ego 动作需要的三样东西。 */
export async function egoRunInfo(account, opts = {}) {
  const platform = platformOf(account.platform);
  if (!platform) throw new Error(`未知平台 ${account.platform}`);
  assertEgoSpaceUnique(account);
  const profileId = await ensureEgoProfile(account, opts);
  return { platform, profileId, space: egoSpaceName(account), cfg: readConfig() };
}

/** ego 后端的「打开」：建/复用 TaskSpace，把页面导到工作台或登录页。 */
export async function egoOpenAccount(account, mode) {
  const { platform, profileId, space, cfg } = await egoRunInfo(account, { launch: true });
  // egoRunInfo 返回的是平台基础定义，打开要用「平台 × 身份」的变体（买家/卖家入口不同）
  const pv = accountPlatformOf(account) || platform;
  const shopUrl = String(account.url || '').trim();
  const workUrl = shopUrl || pv.workUrl || pv.homeUrl;
  const urls = mode === 'login'
    ? [pv.loginUrl]
    : [workUrl].concat(cfg.openWorkTab && workUrl !== pv.homeUrl ? [pv.homeUrl] : []);
  // v0.21.5：记着的窗口已经不在时，明确告诉用户「会新建一个」，别让人以为数据丢了。
  const lostSpace = Number(account.egoSpaceId) > 0 && !egoSpaceExists(space, account.egoSpaceId);
  const r = await egoOpen({ space, spaceId: account.egoSpaceId || 0, profileId, urls }, { egoliteCli: cfg.egoliteCli, timeoutMs: 120000 });
  if (r.ok === false) {
    // 「控制权在用户手里」不是故障，是 ego 新版的硬停策略 —— 直接把人话讲清楚，别把 ego 的英文原文抛给用户
    if (r.code === 'ego_user_in_control') throw new Error(r.error || 'ego 打开失败：这个窗口归你控制');
    throw new Error('ego 打开失败：' + (r.error || '未知原因'));
  }
  const st = egoStatus(cfg);
  const profileName = egoProfileNameOf(profileId);
  // v0.21.18：以 ego 回读的清单为准（名字带编号、id 真实），别再信 task 上的推测值
  const real = await resolveOpenedSpace(r.space || space, r.spaceId, profileId);
  patchAccount(account.id, {
    egoProfile: profileId,
    ...(profileName ? { egoProfileName: profileName } : {}),
    egoSpace: real.name,
    egoSpaceId: real.id,
    lastOpenAt: new Date().toISOString(),
    ...(mode === 'login' ? { pendingLogin: true } : {}),
  });
  setRuntime(account.id, { egoSpace: real.name, egoProfile: profileId, port: 0, pid: 0 });
  egoAppRunningInvalidate();
  refreshEgoInfo(true).catch(() => {});
  // v0.21.25：旧配置里同名的那扇窗顺手关掉，别让用户对着两扇窗猜哪扇算数
  await closeStaleProfileWindows(account, profileId, real.name).catch(() => {});
  return {
    backend: 'egolite', port: 0, pid: 0, cdpUrl: '', profileDir: '',
    space: r.space || space, profileId, spaceId: r.spaceId || null, url: r.url || '', navErrors: r.navErrors || [],
    // v0.19.8：窗口刚打开时的 cookie 罐（含身份 cookie 的值），调用方据此判断「其实已经登录了」
    cookies: Array.isArray(r.cookies) ? r.cookies : null, cookieError: r.cookieError || '',
    reused: !r.created, mode, browser: st.app || st.cli || 'ego lite', urls,
    ...(r.alternativeName
      ? { note: '原来那个窗口归你控制（ego 里任务已结束），已新开窗口「' + r.alternativeName + '」，登录态是同一份。' }
      : (lostSpace
        ? { note: '原来的 ego 窗口已经不存在了，已按当前配置新建窗口「' + (r.space || space) + '」（登录态还是同一份配置）。' }
        : {})),
    ...(r.handOffError ? { handOffError: r.handOffError } : {}),
  };
}

/**
 * ego 后端的登录态检测：**另开一个临时空间**（同 profile）读 cookie，读完立刻收掉。
 *
 * 为什么不在用户那个开着的窗口里读：交给用户控制之后 ego 会把 agent 的浏览器命令硬停，
 * 想读就得 takeOver —— 那等于用户正在用的时候把控制权抢过来（界面闪「agent 调试中」、输入被打断）。
 * 实测同一个 profile 可以同时开两个 TaskSpace、cookie 罐是同一份，所以另开一个读完全等价，
 * 而且「店铺窗口开着」再也不会妨碍定时检测（v0.7.1 那个"开着的店铺被永久跳过"就是这么来的）。
 */
export async function egoCheckAccount(account, opts = {}) {
  if (account.shelfhub?.exclusive) verifyDedicatedProfile(account, await refreshEgoInfo(true));
  const cfg = readConfig();
  const platform = accountPlatformOf(account) || platformOf(account.platform);
  const checkedAt = new Date().toISOString();
  // 同名店铺在 ego 里会落到同一个空间/窗口 —— 检测前先挡，别把别家的登录态当自己的。
  try { assertEgoSpaceUnique(account); } catch (err) {
    return {
      ok: false, loggedIn: false, evidence: 'none', backend: 'egolite', running: false, stale: false, checkedAt,
      space: egoSpaceName(account), profileId: '', reason: String((err && err.message) || err),
    };
  }
  const space = egoSpaceName(account);
  let profileId = '';
  try { profileId = normalizeEgoProfileId(account.egoProfile); } catch (err) {
    return {
      ok: false, loggedIn: false, evidence: 'none', backend: 'egolite', running: false, stale: false, checkedAt,
      space, profileId: '', reason: '这个店铺记着的 ego profile 名称不合法：' + String((err && err.message) || err),
    };
  }
  // 记着的 profile 可能已经被用户在 ego 里删了：**确认**没了才清掉，让下次「打开」重新分配，
  // 否则 Chrome 会用 --profile-directory 自动新建一个同名 profile，污染 ego 的 profile 列表。
  // v0.21.5：读不到列表（CLI 报错/超时）不算确认，保留绑定 —— 以前这里会把绑定悄悄清空。
  if (profileId) {
    const info = await refreshEgoInfo(false).catch(() => null);
    const profiles = (info && info.profiles) || [];
    const judged = judgeEgoProfileBinding({
      id: profileId,
      name: account.egoProfileName,
      profiles,
      profilesOk: Boolean(info && info.profilesOk),
      profilesSource: String((info && info.profilesSource) || ''),
      diskProfiles: (info && info.diskProfiles) || [],
    });
    if (judged.action === 'match' && judged.profile) {
      const nextId = String(judged.profile.id);
      const nextName = String(judged.profile.name || '');
      if (nextId !== profileId || (nextName && nextName !== String(account.egoProfileName || ''))) {
        patchAccount(account.id, { egoProfile: nextId, egoProfileName: nextName });
        profileId = nextId;
        account = findAccount(account.id) || account;
      }
    } else if (judged.action === 'gone') {
      const oldName = String(account.egoProfileName || '');
      patchAccount(account.id, {
        egoProfile: '', egoProfileName: '', egoSharedProfile: false,
        egoProfileNote: '原配置「' + profileId + (oldName ? '（' + oldName + '）' : '') + '」在 ego 里已不存在，已清空；下次打开时会重新分配',
      });
      appendDebug('ego-profile-gone', { account: account.id, egoProfile: profileId, egoProfileName: oldName, source: 'check' });
      profileId = '';
      account = findAccount(account.id) || account;
    }
  }
  // v0.21.17：**没记 profile 也能读**。窗口现在就开着（按名字/编号认），先读它；
  // 读得到就照常判登录态 —— 以前这里一看到「没分配 profile」就直接报未检测到，
  // 用户在窗口里登好了也白搭。profile 只在需要「打开这家店」时才必须有。
  // v0.21.15：不再有「要不要开窗」的开关 —— 档案是 v20 应用绑定加密，磁盘和后台都读不出真 cookie，
  // 唯一拿得到真登录态的路就是让 ego 把这家店打开再读（读到的就是它自己登录出来的那份）。
  // 于是这里只剩一件事：先只读这家店已经开的窗口，读不到就把它打开再读一次。
  let r = await egoReadCookies({ space: String(account.egoSpace || '') || space, spaceId: account.egoSpaceId || 0, profileId, domains: platform.cookieDomains }, { egoliteCli: cfg.egoliteCli, timeoutMs: 60000 });
  if (r.ok === false && !profileId) {
    return {
      ok: true, loggedIn: false, evidence: 'none', backend: 'egolite', running: false, stale: false, checkedAt,
      space, profileId: '', code: String(r.code || 'space_absent'),
      reason: '没读到登录态：这家店既没有开着的窗口、也还没分配 ego profile —— 点「打开」让插件分配一个并进后台，登录完再点「完成并保存」',
    };
  }
  if (r.ok === false) {
    try {
      const opened = await egoOpenAccount(account, 'check');
      if (opened && Array.isArray(opened.cookies) && opened.cookies.length) {
        r = {
          ok: true, url: opened.url || '', cookies: opened.cookies, cookieError: opened.cookieError || '',
          space: opened.space, reused: false, openedForCheck: true,
        };
      } else {
        // 打开成功但那次没带 cookie 回来：再读一次已经打开的窗口
        r = await egoReadCookies({ space, spaceId: account.egoSpaceId || 0, profileId, domains: platform.cookieDomains }, { egoliteCli: cfg.egoliteCli, timeoutMs: 60000 });
        if (r && r.ok) r.openedForCheck = true;
      }
    } catch (e) {
      // 打不开：把打开失败的原因记下来，别把英文原样丢给用户
      r.lastOpenError = String((e && e.message) || e);
    }
  }
  if (r.ok === false) {
    const code = String(r.code || '');
    const openFailed = r.lastOpenError ? '（打开也没成功：' + r.lastOpenError + '）' : '';
    const reason = code === 'user_control'
      ? '这家店的窗口归你控制（ego 已切到手动），检测不去抢：关掉那个窗口再检测，或直接在里面看'
      : code === 'ego_not_running'
        ? 'ego lite 没启动起来：点「启动 ego」或点店铺的「打开」'
        : code === 'space_absent'
          ? '没读到登录态' + openFailed + '：点这家店的「打开」看它是停在登录页还是已经在店里'
          : '没读到登录态' + openFailed + '：' + (r.error || '未知原因');
    return {
      ok: false, loggedIn: false, evidence: 'none', backend: 'egolite', running: false, stale: false, checkedAt,
      space, profileId, code, reason,
    };
  }  const cookies = Array.isArray(r.cookies) ? r.cookies : [];
  const judged = judgeLogin(cookies, r.url || '', platform, { cookieReadOk: !r.cookieError, page: r.pageEvidence || null });
  const tokenExpiry = tokenExpiryOf(cookies, platform);
  const out = {
    ...judged, backend: 'egolite', space, profileId, running: egoSpaceExists(space, account.egoSpaceId),
    url: r.url || '', cookieCount: cookies.length, tokenExpiry, checkedAt,
    ...(r.openedForCheck ? { openedForCheck: true } : {}),
    ...(r.reused ? { reusedWindow: String(r.space || space) } : { probeSpace: r.temp || '' }),
    ...(r.cookieError ? { cookieError: String(r.cookieError) } : {}),
    ...(r.pageEvidence ? { pageEvidence: r.pageEvidence } : {}),
  };
  if (out.loggedIn === false && out.evidence === 'login-page') {
    out.reason = account.lastLoginAt ? '登录已失效，请重新登录' : '未登录，请前往登录页登录';
  }
  refreshEgoInfo(true).catch(() => {});
  return out;
}

/** ego 后端的「关闭」：收掉 TaskSpace（登录态留在 profile 里，不丢）。 */
export async function egoCloseAccount(account, opts = {}) {
  const cfg = readConfig();
  const space = egoSpaceName(account);
  const r = await egoClose({ space, spaceId: account.egoSpaceId || 0 }, { egoliteCli: cfg.egoliteCli, timeoutMs: 90000 });
  if (opts.clearPending !== false) patchAccount(account.id, { pendingLogin: false });
  setRuntime(account.id, null);
  refreshEgoInfo(true).catch(() => {});
  return {
    closed: r.ok !== false, closedBy: 'ego', backend: 'egolite', space,
    alreadyClosed: Boolean(r.alreadyClosed || r.appNotRunning),
    ...(r.ok === false ? { error: String(r.error || '') } : {}),
  };
}

/**
 * ego 后端的「清空重登」：只清这个店铺**平台域名下的** cookie，再回登录页。
 * 为什么不整仓清：profile 不够时插件允许两个不同平台的店铺共用一个 profile（egoSharedProfile），
 * 整仓清会把同 profile 的另一个店铺也登出（v0.8.0 修）。
 */
export async function egoResetAccount(account) {
  const { platform, profileId, space, cfg } = await egoRunInfo(account, { launch: true });
  const r = await egoReset({ space, spaceId: account.egoSpaceId || 0, profileId, url: platform.loginUrl, domains: platform.cookieDomains }, { egoliteCli: cfg.egoliteCli, timeoutMs: 120000 });
  if (r.ok === false) return { ok: false, backend: 'egolite', space, profileId, error: 'ego 重置失败：' + (r.error || '未知原因') };
  const profileName = egoProfileNameOf(profileId);
  patchAccount(account.id, {
    egoProfile: profileId, ...(profileName ? { egoProfileName: profileName } : {}),
    egoSpace: r.space || space, egoSpaceId: Number(r.spaceId) || account.egoSpaceId || 0, port: 0,
    // 部分清掉时不抹掉上一次的检测结论：档案里可能还留着没删掉的 cookie，
    // 直接写"未登录"会让界面与真实档案状态不一致。
    ...(r.partial ? {} : { lastCheck: null, lastCheckAt: null, lastLoginAt: null }),
    pendingLogin: true,
  });
  egoAppRunningInvalidate();
  refreshEgoInfo(true).catch(() => {});
  return {
    ok: true, backend: 'egolite', space, profileId,
    cleared: Number(r.cleared) > 0 ? Number(r.cleared) : 0,
    wholeJar: Boolean(r.wholeJar), wholeJarSkipped: Boolean(r.wholeJarSkipped),
    clearError: r.clearError || null, url: r.url || '',
  };
}

/**
 * ego 后端的「完成并保存」：验一次登录 → 存状态。
 *
 * **故意不关 TaskSpace**（v0.7.1 起）：ego 的空间是独立窗口，留着不影响用户正常用浏览器，
 * 关掉再重开只会让登录态多一次「落盘 → 读回」的机会，没有必要（那套 `关闭→复核` 是 Chrome 时代
 * 为了确认会话级 cookie 真的写进档案才加的）。想收掉窗口请显式点「关闭」。
 */
export async function egoFinishAccount(account) {
  const check = await egoCheckAccount(account, { silent: true });
  const patch = checkPatch(check);
  if (check.loggedIn) { patch.pendingLogin = false; }
  patchAccount(account.id, patch);
  appendDebug('finish', { account: account.id, platform: account.platform, backend: 'egolite', saved: Boolean(check.loggedIn), closed: false, keptSpace: true, result: { loggedIn: check.loggedIn, evidence: check.evidence, url: check.url, cookieCount: check.cookieCount } });
  refreshEgoInfo(true).catch(() => {});
  if (!check.loggedIn) {
    return { ok: true, saved: false, check, closed: false, keptSpace: true, backend: 'egolite', reason: check.reason || '还没登录成功，先在那个窗口里把登录走完再点保存' };
  }
  return { ok: true, saved: true, check, closed: false, keptSpace: true, backend: 'egolite', space: egoSpaceName(account) };
}
