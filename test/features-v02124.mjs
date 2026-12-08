/**
 * features-v02124.mjs —— v0.21.24：换配置要关旧窗口、新窗口要看得见
 *
 * 用户问（原话）：「为什么原profile的窗口没关，新建窗口也没看到」
 * 1) 以前换配置只把 `egoSpaceId` 清 0，窗口留着 → 用户看到「原 profile 的窗口没关」；
 * 2) 自动登录跳过（扫码/没密码/没账号）时什么都不开 → 用户看到「新建窗口也没看到」；
 * 3) 就算开了，窗口压在一堆窗口后面也不一定看得见 → 交还控制权前要 bringToFront。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const pkg = JSON.parse(read('package.json'));
const routes = read('lib/server/routes.mjs');
const ego = read('lib/ego.mjs');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
let passed = 0;
const failures = [];

function grab(src, signature) {
  const at = src.indexOf(signature);
  assert.ok(at >= 0, '找不到 ' + signature);
  let depth = 0;
  for (let k = src.indexOf('{', at); k < src.length; k += 1) {
    if (src[k] === '{') depth += 1;
    else if (src[k] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(at, k + 1);
    }
  }
  throw new Error('函数没有闭合：' + signature);
}

test('A1 换配置时记下旧窗口（名字 + id）', () => {
  assert.match(routes, /let oldWindow = null;/);
  const fn = grab(routes, 'function closeOldProfileWindow');
  assert.match(fn, /const space = String\(binding\.space \|\| ''\)\.trim\(\);/);
  assert.match(fn, /const spaceId = Number\(binding\.spaceId\) \|\| 0;/);
  assert.match(routes, /oldWindow = \{\s*\n\s*space: String\(account\.egoSpace \|\| ''\),\s*\n\s*spaceId: Number\(account\.egoSpaceId\) \|\| 0,/);
});

test('A2 保存后真的去关旧窗口，并且不影响保存响应', () => {
  assert.match(routes, /if \(profileSwitched && oldWindow\) closeOldProfileWindow\(oldWindow\);/);
  const fn = grab(routes, 'function closeOldProfileWindow');
  assert.match(fn, /void \(async \(\) => \{/);
  assert.match(fn, /await egoClose\(\{ space, spaceId \}\)/);
  assert.match(fn, /appendDebug\('ego-profile-switch-close'/);
  assert.match(fn, /appendDebug\('ego-profile-switch-close-failed'/);
});

test('A3 只关「还归我们管」的窗口：ego 拒绝关的不能抛错', () => {
  const fn = grab(routes, 'function closeOldProfileWindow');
  assert.match(fn, /catch \(err\) \{[\s\S]{0,160}profile-switch-close-failed/);
  assert.match(fn, /if \(!space && !spaceId\) return;/);
});

test('B1 跳过自动登录时也要把新窗口开出来', () => {
  const fn = grab(routes, 'function startProfileSwitchAutoLogin');
  assert.match(routes, /function openNewProfileWindow\(accountId, cfg\)/);
  assert.match(fn, /if \(normalizeLoginMode\(fresh\.loginMode\) === 'qrcode'\) \{\s*\n\s*openNewProfileWindow\(fresh\.id, cfg\);[\s\S]{0,40}return 'skipped:login-mode';/);
  assert.match(fn, /if \(!String\(fresh\.loginName \|\| ''\)\.trim\(\)\) \{\s*\n\s*openNewProfileWindow\(fresh\.id, cfg\);[\s\S]{0,40}return 'skipped:no-login-name';/);
  assert.match(fn, /if \(!pw\) \{\s*\n\s*openNewProfileWindow\(fresh\.id, cfg\);[\s\S]{0,40}return 'skipped:no-password';/);
});

test('B2 开窗口走「登录页 + 待登录」语义，并且失败要留痕', () => {
  const fn = grab(routes, 'function openNewProfileWindow');
  assert.match(fn, /egoOpenAccount\(\{ \.\.\.fresh, pendingLogin: true \}, 'login'\)/);
  assert.match(fn, /appendDebug\('ego-profile-switch-open'/);
  assert.match(fn, /appendDebug\('ego-profile-switch-open-failed'/);
});

test('C1 open / autofill 交还控制权前把窗口提到最前', () => {
  const openAt = ego.indexOf("if (op === 'open')");
  const fillAt = ego.indexOf("if (op === 'autofill')");
  assert.ok(openAt > 0 && fillAt > 0, '找到两个 op');
  const openBody = ego.slice(openAt, fillAt);
  assert.match(openBody, /await page\.cdp\('Page\.bringToFront', \{\}\)\.catch\(\(\) => \{\}\);\s*\n\s*await handOff\(\);/);
  const fillBody = ego.slice(fillAt, fillAt + 6000);
  assert.match(fillBody, /await page\.cdp\('Page\.bringToFront', \{\}\)\.catch\(\(\) => \{\}\);\s*\n\s*await handOff\(\);/);
});

test('C2 前端提示要说「窗口已开着」，别让人再去找「去登录」', () => {
  const cli = read('lib/client.js');
  assert.match(cli, /已换配置[\s\S]{0,80}点「去登录」进窗口登一次/);
});

test('D1 版本号 >= 0.21.24', () => {
  const v = String(pkg.version || '').split('.').map((n) => parseInt(n, 10) || 0);
  assert.ok(v[0] > 0 || v[1] > 21 || (v[1] === 21 && v[2] >= 24), '版本号要提到 0.21.24，当前 ' + pkg.version);
});

for (const t of tests) {
  try {
    t.fn();
    passed += 1;
    console.log('  ✓ ' + t.name);
  } catch (e) {
    failures.push({ name: t.name, err: e });
    console.log('  ✗ ' + t.name);
  }
}

console.log('\n' + (failures.length ? '\u2717 失败 ' + failures.length + ' 项 / 共 ' + (passed + failures.length) : '\u2713 全部通过（' + passed + ' 项）'));
if (failures.length) {
  for (const f of failures) console.log('\n--- ' + f.name + '\n' + (f.err && f.err.stack ? f.err.stack : f.err));
  process.exit(1);
}
