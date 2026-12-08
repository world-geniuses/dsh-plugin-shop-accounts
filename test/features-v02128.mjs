// v0.21.28：保活适配 Chrome 后端（不只 ego）
//
// 之前保活整条链路写死 ego：ensureEgoApp + egoOpenAccount + egoPing + egoCheckAccount
// + autoLogin({ backend: 'egolite' })。用户问「其他浏览器做适配了吗」，答案是不能 ——
// Chrome 后端（backend.chrome / 自己指定的浏览器）一开保活就会被拉去开 ego 窗口。
//
// 这一版按 `backendFor(cfg)` 分支：
//   · ego    —— 原样（egoPing 发 page.fetch）
//   · chrome —— openAccount 复用/起窗口，chromePing 走 CDP `Runtime.evaluate` 里的
//                `fetch(..., {credentials:'include'})`，判活/重登/快照都走 Chrome 那套。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(root, 'lib/keepalive.mjs'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed += 1; console.log('  \u2713 ' + name); } catch (e) { failures.push({ name, err: e }); console.log('  \u2717 ' + name); }
}

// 从源码里抠出一个函数体（先配平参数括号，再配平花括号）
function grabFn(text, signature) {
  const at = text.indexOf(signature);
  if (at < 0) throw new Error('找不到 ' + signature);
  let i = text.indexOf('(', at);
  let depth = 0;
  for (; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') { depth -= 1; if (depth === 0) { i += 1; break; } }
  }
  let j = text.indexOf('{', i);
  depth = 0;
  for (; j < text.length; j += 1) {
    if (text[j] === '{') depth += 1;
    else if (text[j] === '}') { depth -= 1; if (depth === 0) { j += 1; break; } }
  }
  const head = text.slice(at, i);
  return head + text.slice(i, j);
}

// ── A. 后端分支 ─────────────────────────────────────────────────────────────
test('A1 保活按 backendFor(cfg) 分支，而不是写死 ego', () => {
  assert.match(src, /const backend = backendFor\(cfg\);/, '缺少 backend 变量');
  assert.match(src, /backend === 'egolite' \? await egoOpenAccount\(account, 'check'\) : await openAccount\(account, 'check'\)/,
    '打开窗口没有按后端分支');
});

test('A2 只有 ego 后端才自动启动 ego 进程', () => {
  assert.match(src, /if \(backend === 'egolite' && ka\.autoStartEgo\)/, 'autoStartEgo 没跟后端绑定');
});

test('A3 chrome 后端用 openAccount（复用在跑的窗口），不再拉 ego', () => {
  assert.match(src, /import \{ openAccount \} from '\.\/account-ops\.mjs';/, '没引入 openAccount');
  assert.ok(!/egoOpenAccount\(account, 'check'\);/m.test(src.replace(/backend === 'egolite' \? await egoOpenAccount/m, '')), '还残留无条件 egoOpenAccount');
});

test('A4 重登时把真实后端传下去（不再写死 egolite）', () => {
  assert.match(src, /autoLogin\(fresh, \{ password: pw, backend, cfg \}\)/, 'autoLogin 没传 backend');
  assert.ok(!/backend: 'egolite', cfg \}\)/.test(src), "autoLogin 还写死 backend: 'egolite'");
});

test('A5 判会话走 checkAccount（自己会按后端分流）', () => {
  assert.match(src, /import \{ checkAccount \} from '\.\/identity\/login-state\.mjs';/, '没引入 checkAccount');
  assert.match(src, /await checkAccount\(fresh, \{ silent: true \}\)/, '没用 checkAccount 判会话');
  assert.ok(!/egoCheckAccount\(/.test(src), '还残留 egoCheckAccount');
});

// ── B. chromePing ──────────────────────────────────────────────────────────
test('B1 chromePing 在页面里跑带 cookie 的 fetch', () => {
  const fn = grabFn(src, 'export async function chromePing(account, targetUrl)');
  assert.match(fn, /Runtime\.evaluate/, '没走 Runtime\.evaluate');
  assert.match(fn, /credentials: \\'include\\'/ , 'fetch 没带 credentials');
  assert.match(fn, /awaitPromise: true/, '没等 Promise 结果');
  assert.match(fn, /returnByValue: true/, '没要返回值');
});

test('B2 chromePing 复用已停在该站点的标签页，没有就退回第一个', () => {
  const fn = grabFn(src, 'export async function chromePing(account, targetUrl)');
  assert.match(fn, /pages\.find\(\(p\) => hostOf\(p\.url\) === host\) \|\| pages\.find\(\(p\) => hostOf\(p\.url\)\) \|\| pages\[0\]/,
    '选标签页的逻辑不对');
});

test('B3 chromePing 判了登录墙（状态码 / 落到 login）', () => {
  const fn = grabFn(src, 'export async function chromePing(account, targetUrl)');
  assert.match(fn, /status === 0 \|\| status >= 400 \|\| \/\\\/login\|passport\|signin\/i\.test\(respUrl\)/, '登录墙判断缺失或改坏');
});

test('B4 没有端口/没有地址/没有标签页都给明确 code', () => {
  const fn = grabFn(src, 'export async function chromePing(account, targetUrl)');
  for (const code of ['no_port', 'no_url', 'no_page']) {
    assert.ok(fn.includes("code: '" + code + "'"), '缺 code ' + code);
  }
});

test('B5 没用 ego 的 page.fetch（那是 ego 运行时里的 API）', () => {
  const fn = grabFn(src, 'export async function chromePing(account, targetUrl)');
  assert.ok(!/page\.fetch/.test(fn), 'chromePing 里不该出现 page.fetch');
});

// ── C. 快照与结果字段 ──────────────────────────────────────────────────────
test('C1 chrome 后端成功时从调试端口读整罐 cookie 存快照', () => {
  assert.match(src, /import \{ cdpCall, getAllCookies, listPages \} from '\.\/cdp\.mjs';/, '没引入 getAllCookies');
  assert.match(src, /if \(!snap\.length && backend === 'chrome'\)/, '快照没按后端分支');
  assert.match(src, /await getAllCookies\(port\)/, '没用 getAllCookies');
});

test('C2 结果里带 backend（界面上能看出这趟走的是谁）', () => {
  assert.match(src, /\n    backend,\n/, '结果缺 backend');
});

// ── D. 版本 ────────────────────────────────────────────────────────────────
test('D1 版本至少 0.21.28', () => {
  const [maj, min, pat] = pkg.version.split('.').map(Number);
  assert.ok(maj === 0 && (min > 21 || (min === 21 && pat >= 28)), '当前版本 ' + pkg.version);
});

test('D2 package.json 的 test 链里带这个套件', () => {
  assert.match(pkg.scripts.test, /features-v02128\.mjs/, 'test 链没加 features-v02128');
});

// ── E. 真跑一次纯逻辑（不需要浏览器）────────────────────────────────────────
const mod = await import('file:///' + path.join(root, 'lib/keepalive.mjs').replace(/\\/g, '/'));
test('E1 chromePing 没有端口直接回 no_port（不抛异常）', async () => {
  const r = await mod.chromePing({ id: 'x', port: 0 }, 'https://mms.pinduoduo.com/goods/goods_list');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'no_port');
  assert.equal(r.backend, 'chrome');
});

test('E2 chromePing 地址不是 http(s) 回 no_url', async () => {
  const r = await mod.chromePing({ id: 'x', port: 9333 }, 'about:blank');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'no_url');
});

console.log('\n' + (failures.length ? '\u2717 失败 ' + failures.length + ' 项 / 共 ' + (passed + failures.length) : '\u2713 全部通过（' + passed + ' 项）'));
if (failures.length) {
  for (const f of failures) console.log('\n--- ' + f.name + '\n' + (f.err && f.err.stack ? f.err.stack : f.err));
  process.exit(1);
}
