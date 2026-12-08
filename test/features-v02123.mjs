/**
 * features-v02123.mjs —— v0.21.23：需要人过验证时要主动叫人
 *
 * 用户问（原话）：「仍需我出手时会提示吗」
 * v0.21.22 换配置后自动登录是在后台跑的：撞上验证码时只把 `pendingLogin` 和一句
 * `lastCheckError` 写进账号，界面就挂个含糊的「等待登录」，人根本不知道轮到自己了。
 * 现在写 `needsUser/needsUserAt/needsUserReason`，前端弹一次提示 + 行内挂「需人工验证」。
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

test('A1 需要人工时写三个字段（标记/时间/原因）', () => {
  const fn = grab(routes, 'function recordLoginOutcome');
  assert.match(fn, /needsUser: true,/);
  assert.match(fn, /needsUserAt: at,/);
  assert.match(fn, /needsUserReason: String\(result\.hint \|\|/);
});

test('A2 登录成功后要把这三个字段清掉（否则红灯一直挂着）', () => {
  const fn = grab(routes, 'function recordLoginOutcome');
  assert.match(fn, /needsUser: false,/);
  assert.match(fn, /needsUserAt: '',/);
  assert.match(fn, /needsUserReason: '',/);
});

test('A3 只在「需要人工」那一支写，密码错不冒充', () => {
  const fn = grab(routes, 'function recordLoginOutcome');
  const bad = fn.slice(fn.indexOf("code === 'AUTOLOGIN_BAD_CREDENTIALS'"));
  assert.doesNotMatch(bad.slice(0, 400), /needsUser: true/, '密码不对应该叫人改密码，不是叫人过验证码');
});

test('B1 行内状态显示「需人工验证」，并把原因挂在悬停说明里', () => {
  const fn = grab(cli, 'function statusOf(account)');
  assert.match(fn, /if \(account\.needsUser && account\.pendingLogin\) \{/);
  assert.match(fn, /text: '需人工验证'/);
  assert.match(fn, /title: String\(account\.needsUserReason \|\|/);
});

test('B2 保留原来的「等待登录」兜底（没标 needsUser 时不乱喊）', () => {
  const fn = grab(cli, 'function statusOf(account)');
  assert.match(fn, /if \(account\.pendingLogin\) return \{ color: '#e0a84e', text: '等待登录', tone: 'warn' \};/);
});

test('B3 主动弹一次提示（说清是哪个店、为什么、接下来点什么）', () => {
  assert.match(cli, /var announcedNeeds = React\.useRef\(\{\}\);/);
  assert.match(cli, /if \(!na\.needsUser \|\| !mark \|\| announcedNeeds\.current\[na\.id\] === mark\) continue;/);
  assert.match(cli, /toast\('warn', '需要你在窗口里过一下验证：'/);
  assert.match(cli, /过完点「完成并保存」/);
});

test('B4 同一次需要人工只喊一次（10 秒轮询不能连环催）', () => {
  assert.match(cli, /announcedNeeds\.current\[na\.id\] = mark;/);
});

test('B5 提示挂在 load 里、拿到最新状态之后（不能靠用户手动刷新）', () => {
  const at = cli.indexOf('var announcedNeeds = React.useRef({});');
  const loadAt = cli.indexOf('function load(silent, fresh)');
  assert.ok(loadAt > at, 'ref 要先声明，load 里才能用');
  const body = cli.slice(cli.indexOf('setState({ loading: false, data: data, error: null });', loadAt));
  assert.match(body.slice(0, 900), /needsUser/, 'load 成功后立刻检查');
});

test('C1 版本号 >= 0.21.23', () => {
  const v = String(pkg.version || '').split('.').map((n) => parseInt(n, 10) || 0);
  assert.ok(v[0] > 0 || v[1] > 21 || (v[1] === 21 && v[2] >= 23), '版本号要提到 0.21.23，当前 ' + pkg.version);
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
