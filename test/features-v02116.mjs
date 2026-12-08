/**
 * features-v02116.mjs —— v0.21.16：ego 不让读 cookie 时，用页面取证判登录态
 *
 * 需求（用户原话）：「登录上去，我去点那个完成并保存，说未检测到」。
 * 根因：窗口交还用户后 ego 拒绝 Network.getAllCookies（Reading cookies is not allowed），
 * 一条 cookie 都拿不到 → judgeLogin 只能判未登录 → 「完成并保存」永远存不上。
 *
 * 这组断言钉住：页面取证采到了什么、怎么判、什么情况下**不许**冒充已登录。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const pkg = JSON.parse(read('package.json'));
const { judgeLogin, judgePageEvidence, platformOf, looksLikeLoginPage } = await import('../lib/platforms.mjs');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
let passed = 0;
const failures = [];

const taobao = platformOf('taobao');
const douyin = platformOf('douyin');
const TB_URL = 'https://qn.taobao.com/home.htm/QnworkbenchHome/';
// 实测采集到的那一份（2026-12-07，店铺-韩品兰坊，ego 已交还用户控制）
const TB_PAGE = {
  title: '千牛商家工作台',
  cookieNames: ['t', 'thw', 'arms_uid', 'p_h5_u', 'cnaui', 'aui', 'sca', '_tb_token_', 'xlly_s', 'sn', 'cna', 'tfstk'],
  loginWords: [],
  passwordInputs: 0,
  bodyLen: 929,
};

// ── ① 页面取证：真登录的千牛工作台 ──────────────────────────────────────────
test('A1 ego 挡住 cookie 时，停在千牛工作台的窗口判为已登录', () => {
  const r = judgeLogin([], TB_URL, taobao, { cookieReadOk: false, page: TB_PAGE });
  assert.equal(r.loggedIn, true);
  assert.equal(r.evidence, 'page');
  assert.match(r.reason, /千牛商家工作台/);
  assert.match(r.reason, /不让读 cookie/);
});

test('A2 页面取证是独立函数，返回 null 表示判不了（交回未登录兜底）', () => {
  assert.equal(judgePageEvidence(null, TB_URL, taobao), null);
  assert.equal(judgePageEvidence({}, 'https://example.com/', taobao), null);
  assert.equal(
    judgePageEvidence({ title: '百度一下', cookieNames: [], loginWords: [], passwordInputs: 0 }, 'https://www.baidu.com/', taobao),
    null,
  );
});

// ── ② 绝不冒充：登录表单 / 登录页 / 空白页 ────────────────────────────────
test('B1 页面还挂着登录表单（密码框）→ 未登录', () => {
  const r = judgeLogin([], 'https://loginmyseller.taobao.com/', taobao, {
    cookieReadOk: false,
    page: { title: '千牛工作台 - 登录', cookieNames: ['cookie2'], loginWords: [], passwordInputs: 1 },
  });
  assert.equal(r.loggedIn, false);
  assert.equal(r.evidence, 'login-page', '登录页判据优先于页面取证');
});

test('B2 页面有「扫码登录」这类字 → 未登录，并让用户把登录走完', () => {
  const r = judgePageEvidence(
    { title: '登录', cookieNames: ['_tb_token_'], loginWords: ['扫码登录', '密码登录'], passwordInputs: 0 },
    'https://qn.taobao.com/home.htm',
    taobao,
  );
  assert.equal(r.loggedIn, false);
  assert.equal(r.evidence, 'page-login-form');
  assert.match(r.reason, /扫码登录/);
  assert.match(r.reason, /完成并保存/);
});

test('B3 空白页（about:blank）→ 未登录，提示先点「打开」', () => {
  const r = judgeLogin([], 'about:blank', taobao, { cookieReadOk: false, page: null });
  assert.equal(r.loggedIn, false);
  assert.equal(r.evidence, 'blank-window');
  assert.match(r.reason, /空白页/);
  assert.match(r.reason, /打开/);
});

test('B4 标题里带「登录」的站内页面不算已登录', () => {
  const r = judgePageEvidence({ title: '抖店登录-抖店后台', cookieNames: [], loginWords: [], passwordInputs: 0 }, 'https://fxg.jinritemai.com/ffa/g/list', douyin);
  assert.equal(r, null, '判不了就交回兜底，不冒充');
});

// ── ③ 可见 cookie 够数时直接判已登录（含 HttpOnly 之外的平台）────────────────
test('C1 可见身份 cookie 命中够数 → 已登录（evidence=cookie-visible）', () => {
  const r = judgePageEvidence(
    { title: '抖店', cookieNames: ['sessionid', 'sessionid_ss', 'ttwid'], loginWords: [], passwordInputs: 0 },
    'https://fxg.jinritemai.com/ffa/g/list',
    douyin,
  );
  assert.equal(r.loggedIn, true);
  assert.equal(r.evidence, 'cookie-visible');
  assert.deepEqual(r.matched.sort(), ['sessionid', 'sessionid_ss'].sort());
});

test('C2 cookie 读得到且为空时，页面证据不参与（老行为不变）', () => {
  const r = judgeLogin([], 'https://qn.taobao.com/home.htm', taobao, { cookieReadOk: true, page: TB_PAGE });
  assert.equal(r.loggedIn, false, 'cookie 读得到就只信 cookie');
  assert.equal(r.evidence, 'cookie-weak');
});

// ── ④ 源码接线 ────────────────────────────────────────────────────────────
test('D1 readcookies 采集 pageEvidence：标题 + 可见 cookie 名 + 登录表单线索', () => {
  const src = read('lib/ego.mjs');
  const start = src.indexOf("if (op === 'readcookies')");
  const end = src.indexOf('const { entry } = await findEntry(');
  assert.ok(start > 0 && end > start, '找不到 readcookies 段');
  const block = src.slice(start, end);
  assert.match(block, /let pageEvidence = null;/, '要有页面取证变量');
  assert.match(block, /pageEvidence = await page\.evaluate/, '要在页面里取证（page.evaluate）');
  assert.match(block, /String\(document\.title \|\| ''\)/, '要取标题');
  assert.match(block, /document\.cookie/, '要取可见 cookie 名');
  assert.match(block, /passwordInputs/, '要看有没有密码框');
  assert.match(block, /pageEvidence, space: entry\.name/, '要把取证结果发给上层');
  assert.doesNotMatch(block, /\.(goto|navigate|click|reload|screenshot)\(/, '取证只读，不许导航或点击');
});

test('D2 egoCheckAccount 把取证结果交给 judgeLogin', () => {
  const src = read('lib/ego-lifecycle.mjs');
  assert.match(src, /judgeLogin\(cookies, r\.url \|\| '', platform, \{ cookieReadOk: !r\.cookieError, page: r\.pageEvidence \|\| null \}\)/);
  assert.match(src, /\.\.\.\(r\.pageEvidence \? \{ pageEvidence: r\.pageEvidence \} : \{\}\)/, '检测结果里带上取证，便于排查');
});

test('D3 版本 ≥ 0.21.16', () => {
  const [a, b, c] = String(pkg.version).split('.').map(Number);
  assert.ok(a > 0 || b > 21 || (b === 21 && c >= 16), '版本应 ≥ 0.21.16，实际 ' + pkg.version);
});

// ── 跑 ────────────────────────────────────────────────────────────────────
for (const t of tests) {
  try {
    await t.fn();
    passed += 1;
    console.log('✓ ' + t.name);
  } catch (e) {
    failures.push({ name: t.name, err: e });
    console.log('✗ ' + t.name);
  }
}
console.log('\n' + (failures.length ? '✗ 失败 ' + failures.length + ' 项 / 共 ' + (passed + failures.length) : '✓ 全部通过（' + passed + ' 项）'));
if (failures.length) {
  for (const f of failures) console.log('\n--- ' + f.name + '\n' + (f.err && f.err.stack ? f.err.stack : f.err));
  process.exit(1);
}
