import assert from 'node:assert/strict';
import fs from 'node:fs';

const ROOT = 'D:/dycopy/dsh-plugin-shop-accounts/';
const kaSrc = fs.readFileSync(ROOT + 'lib/keepalive.mjs', 'utf8');
const routeSrc = fs.readFileSync(ROOT + 'lib/server/routes.mjs', 'utf8');
const idxSrc = fs.readFileSync(ROOT + 'lib/index.js', 'utf8');
const storeSrc = fs.readFileSync(ROOT + 'lib/store.mjs', 'utf8');
const clientSrc = fs.readFileSync(ROOT + 'lib/client.js', 'utf8');
const pkg = JSON.parse(fs.readFileSync(ROOT + 'package.json', 'utf8'));

// 真实现（不 stub：normalizeKeepalive / keepaliveDue / keepaliveTarget 都是纯函数）
const ka = await import('file:///' + ROOT + 'lib/keepalive.mjs');

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed += 1; process.stdout.write('  \u2713 ' + name + '\n'); } catch (e) {
    failures.push({ name, err: e });
    process.stdout.write('  \u2717 ' + name + '\n');
  }
}

/** 从 `head` 处取整个函数体：先跳过参数括号，再配平函数体。 */
function grabFn(src, head) {
  const i = src.indexOf(head);
  assert.ok(i >= 0, '找不到 ' + head);
  let k = src.indexOf('(', i);
  let d = 0;
  for (; k < src.length; k++) {
    if (src[k] === '(') d += 1;
    else if (src[k] === ')') { d -= 1; if (d === 0) break; }
  }
  const bodyStart = src.indexOf('{', k);
  let depth = 0;
  for (let j = bodyStart; j < src.length; j++) {
    if (src[j] === '{') depth += 1;
    else if (src[j] === '}') { depth -= 1; if (depth === 0) return src.slice(i, j + 1); }
  }
  throw new Error('配平失败 ' + head);
}

test('A1 默认值：开、每 90 分钟、不停留（一次性 GET 保活）、掉了自动重登、ego 没开就自己起', () => {
  const d = ka.KEEPALIVE_DEFAULTS;
  assert.equal(d.on, true);
  assert.equal(d.everyMin, 90);
  assert.equal(d.dwellSec, 0);
  assert.equal(d.autoRelogin, true);
  assert.equal(d.autoStartEgo, true);
});

test('A2 间隔被夹在 30 ~ 1440 分钟（太密会被平台当异常流量）', () => {
  assert.equal(ka.normalizeKeepalive({ everyMin: 5 }).everyMin, 30);
  assert.equal(ka.normalizeKeepalive({ everyMin: 99999 }).everyMin, 1440);
  assert.equal(ka.normalizeKeepalive({ everyMin: 240 }).everyMin, 240);
  assert.equal(ka.normalizeKeepalive({}).everyMin, 90);
});

test('A3 停留秒数夹在 0 ~ 120；开关能真关掉', () => {
  assert.equal(ka.normalizeKeepalive({ dwellSec: -5 }).dwellSec, 0);
  assert.equal(ka.normalizeKeepalive({ dwellSec: 999 }).dwellSec, 120);
  assert.equal(ka.normalizeKeepalive({ on: false }).on, false);
  assert.equal(ka.normalizeKeepalive({ autoStartEgo: false }).autoStartEgo, false);
  assert.equal(ka.normalizeKeepalive({}).on, true, '默认是开着的');
});

test('A4 到期判断：没保活过 = 到期；刚保活过 ≠ 到期；关掉开关永不到期', () => {
  const now = new Date('2026-12-08T12:00:00Z');
  assert.equal(ka.keepaliveDue({ lastKeepaliveAt: '' }, {}, now), true);
  assert.equal(ka.keepaliveDue({ lastKeepaliveAt: '2026-12-08T11:00:00Z' }, { keepalive: { everyMin: 90 } }, now), false);
  assert.equal(ka.keepaliveDue({ lastKeepaliveAt: '2026-12-08T10:00:00Z' }, { keepalive: { everyMin: 90 } }, now), true);
  assert.equal(ka.keepaliveDue({ lastKeepaliveAt: '' }, { keepalive: { on: false } }, now), false);
  assert.equal(ka.keepaliveDue(null, {}, now), false);
});

test('A5 保活停留页优先用平台「工作页」，其次 url / 首页', () => {
  assert.equal(ka.keepaliveTarget({ platform: 'pdd' }), 'https://mms.pinduoduo.com/goods/goods_list');
  assert.equal(ka.keepaliveTarget({ platform: 'taobao', url: 'https://qn.taobao.com/home.htm' }), 'https://qn.taobao.com/home.htm');
  assert.ok(ka.keepaliveTarget({ platform: 'douyin' }).startsWith('https://'));
  assert.equal(ka.keepaliveTarget({ platform: 'nope' }), '');
});

test('B1 保活成功后写 lastKeepaliveAt，失败标 needsUser 并给原因', () => {
  const fn = grabFn(kaSrc, 'export function applyKeepaliveResult(account, result, now = new Date())');
  assert.match(fn, /lastKeepaliveAt: at/);
  assert.match(fn, /pendingLogin: false, needsUser: false/);
  assert.match(fn, /needsUserAt: at/);
  assert.match(fn, /needsUserReason/);
});

test('B2 保活流程：ego 没开先起 → 开/复用窗口 → 发一次带 cookie 的 GET → 复核 → 掉线自动重登', () => {
  const fn = grabFn(kaSrc, 'export async function runKeepalive(accountId, opts = {})');
  assert.match(fn, /await ensureEgoApp\(cfg\)/);
  assert.match(fn, /if \(backend === 'egolite' && ka\.autoStartEgo\)/);
  assert.match(fn, /ego_start_failed/);
  assert.match(fn, /await egoOpenAccount\(account, 'check'\)/, '打开窗口（回归到 v0.21.28 起按后端三分支，仍要保留 ego 这一支）');
  assert.match(fn, /await egoPing\(|pingOnce\(\)/, '保活要发一次带 cookie 的 GET');
  assert.match(fn, /await checkAccount\(/, '判会话走 checkAccount');
  assert.match(fn, /await autoLogin\(fresh, \{ password: pw, backend, cfg \}\)/, '重登要把真实后端传下去');
  assert.match(fn, /action: loggedIn \? \(relogin \? 'relogin' : 'kept'\) : 'failed'/);
  assert.ok(!/Network\.getAllCookies/.test(fn), '保活不该在 ego 路径上读 cookie');
  assert.ok(!/click\(|\.submit\(|collectJob|prepareJob/.test(fn), '保活里不该有业务动作');
});

test('B3 心跳只跑到期的店，串行执行（不会一次开一堆窗口）', () => {
  const fn = grabFn(kaSrc, 'export async function keepaliveTick(log)');
  assert.match(fn, /filter\(\(a\) => keepaliveDue\(a, cfg\)\)/);
  assert.match(fn, /for \(const a of due\)/);
  assert.match(fn, /await runKeepalive\(a\.id, \{\}\)/);
});

test('C1 路由：GET/PUT /keepalive + POST /keepalive/run', () => {
  assert.match(routeSrc, /import \{ keepaliveDue, keepaliveTarget, normalizeKeepalive, runKeepalive \} from '\.\.\/keepalive\.mjs';/);
  assert.match(routeSrc, /method === 'GET' && p === '\/keepalive'/);
  assert.match(routeSrc, /method === 'PUT' && p === '\/keepalive'/);
  assert.match(routeSrc, /method === 'POST' && p === '\/keepalive\/run'/);
  assert.match(routeSrc, /writeConfig\(\{ keepalive: next \}\)/);
});

test('C2 插件挂载后每 5 分钟跑一次保活心跳，且带重入保护', () => {
  assert.match(idxSrc, /import \{ keepaliveTick, runKeepalive, normalizeKeepalive, keepaliveDue, keepaliveTarget \} from '\.\/keepalive\.mjs';/);
  assert.match(idxSrc, /const keepaliveTimer = setInterval\(\(\) => \{/);
  assert.match(idxSrc, /if \(keepaliveBusy\) return;/);
  assert.match(idxSrc, /5 \* 60 \* 1000/);
  assert.match(idxSrc, /disposers\.push\(\(\) => clearInterval\(keepaliveTimer\)\)/);
});

test('C3 配置里有 keepalive 这一项（默认空对象，坏值由 normalizeKeepalive 洗）', () => {
  assert.ok(/keepalive: \{\},/.test(storeSrc), 'store.mjs 默认配置里没有 keepalive: {}');
});

test('D1 设置页能开关保活、改间隔、立刻保活一次', () => {
  assert.match(clientSrc, /var \[kaOn, setKaOn\] = React\.useState\(true\);/);
  assert.match(clientSrc, /api\('\/keepalive'\)\.then/);
  assert.match(clientSrc, /function saveKeepalive\(next\)/);
  assert.match(clientSrc, /api\('\/keepalive', \{\s*\n\s*method: 'PUT'/);
  assert.match(clientSrc, /function runKeepaliveNow\(\)/);
  assert.match(clientSrc, /api\('\/keepalive\/run', \{ method: 'POST'/);
  assert.match(clientSrc, /'开启保活'/);
  assert.match(clientSrc, /'现在保活一次'/);
  assert.match(clientSrc, /'分钟一趟（30 ~ 1440）'/);
});

test('D2 版本号 >= 0.21.26', () => {
  const [a, b, c] = pkg.version.split('.').map(Number);
  assert.ok(a > 0 || b > 21 || (b === 21 && c >= 26), '版本号没提：' + pkg.version);
});

console.log('\n' + (failures.length ? '\u2717 失败 ' + failures.length + ' 项 / 共 ' + (passed + failures.length) : '\u2713 全部通过（' + passed + ' 项）'));
if (failures.length) {
  for (const f of failures) console.log('\n--- ' + f.name + '\n' + (f.err && f.err.stack ? f.err.stack : f.err));
  process.exit(1);
}
