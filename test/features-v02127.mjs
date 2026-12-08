// v0.21.27：保活改成「在工作页发一次带 cookie 的 GET」（ego 不让读 cookie，但页面里发请求自带凭据）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const egoSrc = fs.readFileSync(path.join(root, 'lib/ego.mjs'), 'utf8');
const kaSrc = fs.readFileSync(path.join(root, 'lib/keepalive.mjs'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed += 1; console.log('  ✓ ' + name); }
  catch (e) { failures.push({ name, err: e }); console.log('  ✗ ' + name); }
}

/** 从源码里抠出函数体（先配平参数括号，再配平函数体花括号）。 */
function grab(src, head) {
  const at = src.indexOf(head);
  assert.ok(at >= 0, '找不到：' + head);
  const parenAt = src.indexOf('(', at);
  let depth = 0; let i = parenAt;
  for (; i < src.length; i += 1) {
    if (src[i] === '(') depth += 1;
    else if (src[i] === ')') { depth -= 1; if (!depth) break; }
  }
  const bodyAt = src.indexOf('{', i);
  depth = 0;
  let j = bodyAt;
  for (; j < src.length; j += 1) {
    if (src[j] === '{') depth += 1;
    else if (src[j] === '}') { depth -= 1; if (!depth) break; }
  }
  return src.slice(at, j + 1);
}

const pingOp = grab(egoSrc, "if (op === 'ping')");
const runFn = grab(kaSrc, 'export async function runKeepalive(accountId, opts = {})');

test('A1 ego 有 ping op，且用 page.fetch 发请求（不是读 cookie）', () => {
  assert.match(pingOp, /page\.fetch\(/);
  assert.ok(!/Network\.getAllCookies|Storage\.getCookies/.test(pingOp), 'ping 不该去读 cookie');
});

test('A2 ping 先找窗口（同 profile、名字带编号也认），没有就回 space_absent，不新开窗', () => {
  assert.match(pingOp, /listTaskSpaces/);
  assert.match(pingOp, /sameProfile/);
  assert.ok(pingOp.includes('\\d+'), '要能认「(2)」这种编号');
  assert.match(pingOp, /space_absent/);
  assert.ok(!/taskSpace\(/.test(pingOp), 'ping 不能新开窗口');
});

test('A3 ping 用 takeOverTaskSpace 接管，结束时一定 handOff 还回去', () => {
  assert.match(pingOp, /takeOverTaskSpace/);
  assert.match(pingOp, /finally/);
  assert.match(pingOp, /task\.handOff\(\)/);
});

test('A4 ping 判「要不要人工」：落到 /login 或页面出现登录字样都算 loginWall', () => {
  assert.match(pingOp, /indexOf\('\/login'\)/);
  assert.match(pingOp, /扫码登录/);
  assert.match(pingOp, /loginWall/);
});

test('A5 ping 结果带 status / bytes / ms（界面上能说「发了多大一个请求」）', () => {
  assert.match(pingOp, /bytes: body\.length/);
  assert.match(pingOp, /ms: Date\.now\(\) - t0/);
});

test('A6 导出了 egoPing（op 名、参数齐全）', () => {
  const fn = grab(egoSrc, 'export async function egoPing(');
  assert.match(fn, /op: 'ping'/);
  assert.match(fn, /profileId/);
  assert.match(fn, /url/);
});

test('B1 保活在开窗之后、复核之前发这次 GET', () => {
  const iOpen = runFn.indexOf("egoOpenAccount(account, 'check')");
  const iPing = runFn.indexOf('pingOnce');
  const iCheck = runFn.indexOf('await checkAccount(');
  assert.ok(iOpen > 0 && iPing > iOpen, 'GET 要在开窗之后');
  assert.ok(iCheck > iPing, 'GET 要在复核之前（命中就不用再接管一次）');
  assert.match(runFn, /backend === 'egolite'\s*\n\s*\? egoPing\(/, 'ego 后端这一支仍要发 page.fetch');
});

test('B2 ping 说还活着就直接记 loggedIn（evidence=fetch），不再多接管一次', () => {
  assert.match(runFn, /const pingAlive = Boolean\(/);
  assert.match(runFn, /evidence: 'fetch'/);
  assert.ok(/pingAlive\s*\n\s*\?\s*\{/.test(runFn), '活着就直接用 ping 的结论');
  assert.ok(/: await checkAccount\(/.test(runFn), '没活着才去复核');
});

test('B3 结果里带 hit（status/bytes/ms），失败不会冒充成功', () => {
  assert.match(runFn, /hit: pingAlive \? \{ status: ping\.status, bytes: ping\.bytes, ms: ping\.ms/);
  assert.match(runFn, /applyKeepaliveResult\(account, result, at\)/);
});

test('B4 默认不停留，但配置里给了 dwellSec 时仍会在 loginWall 后补一次', () => {
  assert.match(kaSrc, /dwellSec: 0,/);
  assert.match(runFn, /ping\.loginWall && dwellSec > 0/);
});

test('C1 版本 ≥ 0.21.27', () => {
  const [a, b, c] = pkg.version.split('.').map(Number);
  assert.ok(a > 0 || (b > 21) || (b === 21 && c >= 27), '版本要 ≥ 0.21.27，当前 ' + pkg.version);
});

test('C2 新测试已挂进 npm test', () => {
  assert.match(pkg.scripts.test, /features-v02127\.mjs/);
});

console.log('\n' + (failures.length ? '✗ 失败 ' + failures.length + ' 项 / 共 ' + (passed + failures.length) : '✓ 全部通过（' + passed + ' 项）'));
if (failures.length) {
  for (const f of failures) console.log('\n--- ' + f.name + '\n' + (f.err && f.err.stack ? f.err.stack : f.err));
  process.exit(1);
}
