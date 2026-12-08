/**
 * features-v02117.mjs —— v0.21.17：窗口名字带编号 / 没分配 profile 也要能检测
 *
 * 用户遇到的两件事（原话：「我都登录了。还说检测不到」）：
 *   ① 拼多多那家店的窗口在 ego 里叫「店铺-吸音隔热教授 (2)」（ego 给同名窗口编号），
 *      插件按原名 `店铺-吸音隔热教授` 找不到 → 读不到 → 未检测到；
 *   ② 那家店 `egoProfile` 是空的（还没分配），`egoCheckAccount` 见到就提前返回
 *      「还没分配 ego profile」，根本不去读已经开着的窗口。
 * 另外 `egoSpaceId` 会撞号：吸音隔热教授和美丽的小小小店都记着 6 —— 只按 id 找会读错店。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const pkg = JSON.parse(read('package.json'));
const egoSrc = read('lib/ego.mjs');
const lifeSrc = read('lib/ego-lifecycle.mjs');

const rc = (() => {
  const start = egoSrc.indexOf("if (op === 'readcookies')");
  const end = egoSrc.indexOf('const { entry } = await findEntry(', start);
  return egoSrc.slice(start, end);
})();

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
let passed = 0;
const failures = [];

// ── ① 按名字认窗口，名字带编号也认 ───────────────────────────────────────────
test('A1 读窗口时把「名字 (2)」当成同一个店铺', () => {
  assert.ok(rc.includes("const strip = (s) => norm(s).replace(/(\\(\\d+\\))+$/, '');"), '要剥掉 ego 的编号后缀');
  assert.match(rc, /strip\(s\.name\) === base/, '名字去编号后相等要算命中');
});

test('A2 多个同名窗口时，挑页面真停在这家店域名上的那个', () => {
  assert.match(rc, /named\.length > 1/, '要处理多个候选');
  assert.match(rc, /domainHit\(\{ domain:/, '要按平台域名筛候选窗口');
});

test('A3 spaceId 只在名字对得上时兜底（id 会撞号）', () => {
  assert.match(rc, /s\.id\) === String\(P\.spaceId\) && base && strip\(s\.name\) === base/, 'id 命中还得名字对得上');
  assert.doesNotMatch(rc, /\|\| \(P\.spaceId && spaces\.find\(\(s\) => s && s\.id && String\(s\.id\) === String\(P\.spaceId\)\)\)/, '不许只按 id 认窗口');
});

test('A4 认窗口仍然只接管、读、交还，不新建空间', () => {
  assert.doesNotMatch(rc, /g\.taskSpace\(/, '绝不新建空间');
  assert.match(rc, /await task\.handOff\(\)/, '读完要交还控制权');
});

// ── ② 没 profile 也先读已开的窗口 ───────────────────────────────────────────
test('B1 读到 cookie 之前不许因为「没 profile」提前返回', () => {
  const readIdx = lifeSrc.indexOf('let r = await egoReadCookies(');
  const bailIdx = lifeSrc.indexOf('if (r.ok === false && !profileId)');
  assert.ok(readIdx > 0, '要有读取调用');
  assert.ok(bailIdx > readIdx, '「没 profile」的提示必须排在读取之后');
  assert.equal(lifeSrc.includes("reason: '这个店铺还没分配 ego profile —— 点「打开」让插件分配一个，然后在弹出的窗口里登录'"), false, '旧的提前返回要删掉');
});

test('B2 没 profile 时读取用记着的窗口名（含编号）', () => {
  assert.match(lifeSrc, /space: String\(account\.egoSpace \|\| ''\) \|\| space/, '要优先用账号上记着的窗口名');
});

test('B3 没 profile 且读不到时，文案给出可执行下一步', () => {
  assert.match(lifeSrc, /没读到登录态：这家店既没有开着的窗口、也还没分配 ego profile/, '要说明两件事都缺');
  assert.match(lifeSrc, /登录完再点「完成并保存」/, '要告诉用户下一步');
});

test('B4 有 profile 时保持原逻辑：读不到就打开再读', () => {
  assert.match(lifeSrc, /const opened = await egoOpenAccount\(account, 'check'\)/, '打开再读的分支还在');
});

// ── ③ 版本 ────────────────────────────────────────────────────────────────
test('C1 版本 ≥ 0.21.17', () => {
  const [a, b, c] = String(pkg.version).split('.').map(Number);
  assert.ok(a > 0 || b > 21 || (b === 21 && c >= 17), '版本应 ≥ 0.21.17，实际 ' + pkg.version);
});

for (const t of tests) {
  try { await t.fn(); passed += 1; console.log('✓ ' + t.name); }
  catch (e) { failures.push({ name: t.name, err: e }); console.log('✗ ' + t.name); }
}
console.log('\n' + (failures.length ? '✗ 失败 ' + failures.length + ' 项 / 共 ' + (passed + failures.length) : '✓ 全部通过（' + passed + ' 项）'));
if (failures.length) {
  for (const f of failures) console.log('\n--- ' + f.name + '\n' + (f.err && f.err.stack ? f.err.stack : f.err));
  process.exit(1);
}
