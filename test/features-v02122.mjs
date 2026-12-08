/**
 * features-v02122.mjs —— v0.21.22：换 ego 用户配置后自动登录新配置
 *
 * 用户问（原话）：「就是切换profile能自动登录吗，废除原先的，自动登录新的」
 * 以前换配置只是清掉 `egoSpaceId` + 标 `pendingLogin`，还得自己点「去登录」。
 * 现在保存时如果配置真的变了，服务端立刻用存的密码在新配置里代填一次，
 * 并把结论写回账号（成功 = 已登录；遇到验证码 = 需要人工，窗口留着）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const pkg = JSON.parse(read('package.json'));
const cli = read('lib/client.js');
const routes = read('lib/server/routes.mjs');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
let passed = 0;
const failures = [];

/** 从源码里抠出一个函数的完整文本（配平花括号）。 */
function grab(src, signature) {
  const at = src.indexOf(signature);
  assert.ok(at >= 0, '找不到 ' + signature);
  let i = src.indexOf('{', at);
  let depth = 0;
  for (let k = i; k < src.length; k += 1) {
    const ch = src[k];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(at, k + 1);
    }
  }
  throw new Error('函数没有闭合：' + signature);
}

test('A1 保存时记录「配置变了」并传给自动登录', () => {
  assert.match(routes, /let profileSwitched = false;/);
  assert.match(routes, /profileSwitched = true;/);
  assert.match(routes, /const autoLoginState = profileSwitched \? startProfileSwitchAutoLogin\(account\.id, readConfig\(\)\) : '';/);
  assert.match(routes, /\.\.\.\(autoLoginState \? \{ autoLogin: autoLoginState \} : \{\}\),/);
});

test('A2 只在配置真的变了才自动登录（保存同一个配置不会平白多开一次窗口）', () => {
  const fn = grab(routes, 'function startProfileSwitchAutoLogin');
  assert.match(routes, /if \(patch\.egoProfile !== String\(account\.egoProfile \|\| ''\)\) \{[\s\S]{0,400}profileSwitched = true;/);
  assert.match(fn, /if \(!fresh\) return 'skipped:gone';/);
});

test('A3 三道闸：不是 ego 后端 / 扫码登录 / 没登录账号 / 没存密码 都不硬登', () => {
  const fn = grab(routes, 'function startProfileSwitchAutoLogin');
  assert.match(fn, /if \(backendFor\(cfg \|\| readConfig\(\)\) !== 'egolite'\) return 'skipped:backend';/);
  assert.match(fn, /if \(normalizeLoginMode\(fresh\.loginMode\) === 'qrcode'\) \{[\s\S]{0,90}return 'skipped:login-mode';/);
  assert.match(fn, /if \(!String\(fresh\.loginName \|\| ''\)\.trim\(\)\) \{[\s\S]{0,90}return 'skipped:no-login-name';/);
  assert.match(fn, /if \(!pw\) \{[\s\S]{0,90}return 'skipped:no-password';/);
});

test('A4 自动登录 = 代填 + 提交后复核 + 写回账号', () => {
  const fn = grab(routes, 'function startProfileSwitchAutoLogin');
  assert.match(fn, /patchAccount\(fresh\.id, \{ pendingLogin: true, lastCheckError: '换配置后正在自动登录…' \}\);/);
  assert.match(fn, /await autoLogin\(fresh, \{ password: pw, backend: 'egolite', cfg: cfg \|\| readConfig\(\) \}\)/);
  assert.match(fn, /confirmLoginAfterAutologin\(fresh,/);
  assert.match(fn, /recordLoginOutcome\(fresh, result\);/);
  assert.match(fn, /appendDebug\('profile-switch-autologin'/);
});

test('A5 后台跑：不等结果、不阻塞保存响应（window 在跑，用户能立刻看到列表变化）', () => {
  const fn = grab(routes, 'function startProfileSwitchAutoLogin');
  assert.match(fn, /void \(async \(\) => \{/, '要用后台异步，不能 await 在请求里');
  assert.doesNotMatch(fn, /return await confirmLoginAfterAutologin\(/, '不能把长时间登录塞进响应当中');
  assert.match(fn, /return 'started';/);
});

test('A6 异常也要落到账号上，不能悄无声息（用户最恨这点）', () => {
  const fn = grab(routes, 'function startProfileSwitchAutoLogin');
  assert.match(fn, /catch \(err\) \{[\s\S]{0,200}appendDebug\('profile-switch-autologin-failed'/);
  assert.match(fn, /lastCheckError: '换配置后自动登录失败：' \+ msg/);
});

test('B1 前端保存后要说清「正在自动登录」', () => {
  assert.match(cli, /if \(state === 'started'\) \{/);
  assert.match(cli, /已换到新配置，正在用保存的密码自动登录/);
});

test('B2 跳过时给出具体原因，别只丢一句「已保存」', () => {
  assert.match(cli, /if \(state\.indexOf\('skipped:'\) === 0\) \{/);
  assert.match(cli, /'skipped:no-password': '这家店没保存密码'/);
  assert.match(cli, /'skipped:login-mode': '这家店是扫码登录'/);
  assert.match(cli, /'skipped:no-login-name': '没填登录账号'/);
});

test('B3 没换配置时保持原来的「已保存」文案', () => {
  assert.match(cli, /props\.onInfo\('已保存'\);\s*\n\s*return null;/);
});

test('C1 版本号 >= 0.21.22', () => {
  const v = String(pkg.version || '').split('.').map((n) => parseInt(n, 10) || 0);
  assert.ok(v[0] > 0 || v[1] > 21 || (v[1] === 21 && v[2] >= 22), '版本号要提到 0.21.22，当前 ' + pkg.version);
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
