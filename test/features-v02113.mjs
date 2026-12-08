#!/usr/bin/env node
/**
 * features-v02113.mjs —— 「检测」只从活窗口读登录态，不新建空间、不另开临时窗口
 *
 * 背景（用户口径逐条落成断言）：
 *   ① 「检测还是拉起我的 ego 跑」—— 旧实现两条路都在 ego 里动手：ego 关着会起一个
 *      --headless 的 ego 进程读档案；ego 开着会用 `g.taskSpace('检测-xxx')` 新建临时空间
 *      （ego 里凭空多出一个窗口）。
 *   ② v0.21.15 定案：档案是 v20 应用绑定加密，磁盘/后台都读不出真 cookie → 检测必须让
 *      ego 把这家店打开再读。于是**开关全部删掉**（checkSpawnsEgo / checkOpensWindow 都不留）：
 *      先只读已开的窗口，读不到就把这家店打开再读。
 *
 * 覆盖：
 *   A. ego.mjs 只读 op（readcookies）：接管已存在空间 → 读 URL + cookie → handOff；不导航、不关窗
 *   B. ego-lifecycle 检测 = egoReadCookies → 失败则 egoOpenAccount(account,'check') → 再读
 *   C. 失败文案可操作（user_control / ego_not_running / space_absent）
 *   D. 配置与界面都不再有那两个开关（设置页只剩浏览器行为项）
 *   E. 检测按钮/一键检测的提示不再声称「不打开窗口」
 *   F. bulkRun 的 check 分支失败要记原因
 *   G. 版本 ≥ 0.21.15
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const egoSrc = read('lib/ego.mjs');
const lifeSrc = read('lib/ego-lifecycle.mjs');
const storeSrc = read('lib/store.mjs');
const clientSrc = read('lib/client.js');
const routeSrc = read('lib/server/routes.mjs');
const pkg = JSON.parse(read('package.json'));

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed += 1; console.log('  ✓ ' + name); }
  catch (e) { failures.push({ name, err: e }); console.log('  ✗ ' + name); }
}

/** 从源码里抠出一个函数体（先配平参数括号，再配平花括号），找不到就抛。 */
function grab(src, signature) {
  const at = src.indexOf(signature);
  if (at < 0) throw new Error('找不到 ' + signature);
  // 先跳过参数列表（默认参数里可能有 `{}`，直接找花括号会截断）
  const pOpen = src.indexOf('(', at);
  let pd = 0;
  let i = pOpen;
  for (; i < src.length; i += 1) {
    if (src[i] === '(') pd += 1;
    else if (src[i] === ')') { pd -= 1; if (pd === 0) break; }
  }
  const open = src.indexOf('{', i);
  let depth = 0;
  for (let k = open; k < src.length; k += 1) {
    if (src[k] === '{') depth += 1;
    else if (src[k] === '}') { depth -= 1; if (depth === 0) return src.slice(at, k + 1); }
  }
  throw new Error('函数没闭合：' + signature);
}

// ── A. 只读 op ─────────────────────────────────────────────────────────────
const readOp = (() => {
  const at = egoSrc.indexOf("if (op === 'readcookies')");
  assert.ok(at > 0, "ego.mjs 里没有 op === 'readcookies' 分支");
  const nextOp = egoSrc.indexOf('if (op ===', at + 10);
  return egoSrc.slice(at, nextOp > at ? nextOp : at + 3000);
})();

test('A1 有 op === \'readcookies\' 的只读分支，并导出 egoReadCookies', () => {
  assert.match(egoSrc, /export async function egoReadCookies/);
});

test('A2 只读分支接管已存在空间（不新建 taskSpace），并交出控制权', () => {
  assert.match(readOp, /takeOverTaskSpace/, '只读必须先接管已存在的空间');
  assert.doesNotMatch(readOp, /\.taskSpace\(/, '只读分支不许新建空间');
  assert.match(readOp, /handOff/, '读完要把控制权还回去');
  const take = readOp.indexOf('takeOverTaskSpace');
  const off = readOp.indexOf('handOff');
  assert.ok(off > take, 'handOff 必须在接管之后');
});

test('A3 只读分支不导航、不点击、不关窗', () => {
  assert.doesNotMatch(readOp, /\.goto\(|\.click\(|\.close\(/, '只读就是只读');
  assert.match(readOp, /getAllCookies/, '要从活窗口读 cookie');
});

test('A4 找不到空间就如实回 space_absent，绝不降级成新开空间', () => {
  assert.match(readOp, /space_absent/);
  assert.doesNotMatch(readOp, /tempSpace/, '不许为了读一次就多开窗口');
});

test('A5 接管失败按原因分类（user_control / space_name_in_use / attach_failed）', () => {
  ['user_control', 'space_name_in_use', 'attach_failed'].forEach((code) => {
    assert.match(readOp, new RegExp(code), '缺 ' + code);
  });
});

// ── B. 检测流程 ────────────────────────────────────────────────────────────
const checkFn = grab(lifeSrc, 'async function egoCheckAccount');

test('B1 检测先只读 egoReadCookies，不再新建临时空间', () => {
  const readAt = checkFn.indexOf('egoReadCookies');
  assert.ok(readAt > 0, '检测没走 egoReadCookies');
  assert.doesNotMatch(checkFn, /egoProbe|taskSpace|tempSpace/, '检测不许在 ego 里新建窗口');
  assert.doesNotMatch(checkFn, /egoOfflineCookies/, '后台读档案这条路已经删了（v20 读不出来）');
});

test('B2 读不到就把这家店打开再读（检测必然要打开）', () => {
  const openAt = checkFn.indexOf("egoOpenAccount(account, 'check')");
  assert.ok(openAt > 0, '缺少「打开再读」');
  assert.ok(openAt > checkFn.indexOf('egoReadCookies'), '先只读，失败才打开');
  assert.match(checkFn, /openedForCheck/, '结果要标记这次是打开后读的');
});

test('B3 「打开」异常被兜住，不把英文错误直接丢给用户', () => {
  assert.match(checkFn, /lastOpenError/);
  assert.match(checkFn, /catch \(e\)/, '打开失败要 catch');
});

test('B4 没有任何「要不要开窗」的开关门控', () => {
  assert.doesNotMatch(checkFn, /allowWindow/, '检测流程里不该再有 allowWindow 门控');
  assert.doesNotMatch(checkFn, /checkSpawnsEgo|checkOpensWindow/, '检测流程里不该再有开窗/起进程开关');
  assert.doesNotMatch(lifeSrc, /EGO_CLOSED/, 'EGO_CLOSED 这条死路已删');
});

// ── C. 失败文案 ────────────────────────────────────────────────────────────
test('C1 失败文案可操作（接管中/没启动/没读到）', () => {
  assert.match(checkFn, /归你控制/, 'user_control 要说清楚是你在用这个窗口');
  assert.match(checkFn, /没启动起来/, 'ego_not_running 要给启动办法');
  assert.match(checkFn, /没读到登录态/, '要老实说没读到');
});

// ── D. 配置与界面 ──────────────────────────────────────────────────────────
test('D1 store 里不再有 checkSpawnsEgo / checkOpensWindow', () => {
  assert.doesNotMatch(storeSrc, /checkSpawnsEgo|checkOpensWindow/, 'store 还剩旧开关');
});

test('D2 设置页不再有这两个勾选，保存也不再带这两个字段', () => {
  assert.doesNotMatch(clientSrc, /checkSpawnsEgo|checkOpensWindow/, 'client 里还剩旧开关');
  assert.doesNotMatch(clientSrc, /没开着的店打开再读|允许后台起无窗口的实例读档案/, '设置页还剩旧勾选');
});

test('D3 路由不再传 allowWindow', () => {
  assert.doesNotMatch(routeSrc, /allowWindow/, '路由还在传 allowWindow');
});

// ── E. 提示文案 ────────────────────────────────────────────────────────────
test('E1 检测按钮的提示不再声称「不打开窗口」', () => {
  assert.doesNotMatch(clientSrc, /不打开窗口/, '提示还在说不打开窗口');
  assert.doesNotMatch(clientSrc, /不启动 ego/, '提示还在说不启动 ego');
  assert.match(clientSrc, /没开就打开这家店再读/, '提示要说清楚「没开就打开再读」');
});

// ── F. bulkRun ────────────────────────────────────────────────────────────
test('F1 bulkRun 的 check 分支失败要记原因', () => {
  const at = clientSrc.indexOf('function bulkRun');
  assert.ok(at > 0, '找不到 bulkRun');
  const seg = clientSrc.slice(at, at + 6000);
  assert.match(seg, /reasons\.push/, '检查失败没记原因');
  assert.match(seg, /c\.reason/, '要用后端给的 reason');
  assert.match(seg, /needUser|needs\.push/, '需要人工验证的要单独列出来');
});

// ── G. 版本 ───────────────────────────────────────────────────────────────
test('G1 版本 ≥ 0.21.15', () => {
  const [maj, min, patch] = pkg.version.split('.').map(Number);
  assert.ok(maj === 0 && (min > 21 || (min === 21 && patch >= 15)), '版本是 ' + pkg.version);
});

console.log('\n' + (failures.length ? '✗ 失败 ' + failures.length + ' 项 / 共 ' + (passed + failures.length) : '✓ 全部通过（' + passed + ' 项）'));
if (failures.length) {
  for (const f of failures) console.log('\n--- ' + f.name + '\n' + (f.err && f.err.stack ? f.err.stack : f.err));
  process.exit(1);
}
