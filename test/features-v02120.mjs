/**
 * features-v02120.mjs —— v0.21.20：已有店铺也能改 ego 用户配置
 *
 * 用户问（原话）：「现在我要是想更改我的店铺的profile。能改吗，比如把吸音隔热教授从用户配置1换到用户配置2」
 * 以前只有「新建店铺」的对话框里能选配置，编辑已有店铺没有这个下拉；
 * 服务端 PUT 虽然认 egoProfile，但换配置后**没有把 egoSpaceId 清掉**，
 * 于是下次「检测/打开」还会按旧 profile 的窗口去找 → 串台。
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
const life = read('lib/ego-lifecycle.mjs');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
let passed = 0;
const failures = [];

test('A1 编辑已有店铺时也渲染用户配置下拉（不再只有新建能选）', () => {
  assert.match(cli, /props\.backend === 'egolite' && h\(Field, \{ label: 'ego 用户配置' \}/);
  assert.doesNotMatch(cli, /!editing && props\.backend === 'egolite' && h\(Field/, '旧的「只有新建才显示」要改掉');
  assert.doesNotMatch(cli, /换一份＝换登录态/, '标题上不要挂说明（用户要求去掉）');
});

test('A2 打开对话框时下拉要预选当前那份配置', () => {
  assert.match(cli, /var \[egoProfile, setEgoProfile\] = React\.useState\(editing \? \(editing\.egoProfile \|\| ''\) : ''\)/);
});

test('A3 编辑时也要去读 ego 的配置列表（否则下拉是空的）', () => {
  assert.match(cli, /if \(props\.backend !== 'egolite'\) return;\s*\n\s*loadEgoChoices\(\);/, '不能因为 editing 就跳过读取');
});

test('A4 保存（PUT）要把选中的配置发给后端，空值＝交回自动分配', () => {
  assert.match(cli, /egoProfile: egoProfile \|\| '',/);
});

test('A5 换了配置要在界面上说清「旧窗口作废、要重新登录」', () => {
  assert.match(cli, /换配置后原来那个 ego 窗口作废，保存后点「打开」重新登录一次/);
});

test('B1 服务端换配置后把 egoSpaceId 清 0（旧窗口属于旧 profile）', () => {
  assert.match(routes, /if \(patch\.egoProfile !== String\(account\.egoProfile \|\| ''\)\) \{/);
  assert.match(routes, /patch\.egoSpaceId = 0;/);
  assert.match(routes, /appendDebug\('ego-profile-switched'/);
});

test('B2 换配置要过「存在 / 同平台同身份不撞车」的闸，且排除自己', () => {
  assert.match(routes, /judgeEgoProfileChoice\(\{/);
  assert.match(routes, /selfId: account\.id/);
});

test('B3 默认配置允许显式指定（v0.21.4 的规则没回退）', () => {
  assert.match(life, /默认配置也允许显式指定/);
  assert.doesNotMatch(life, /code: 'EGO_PROFILE_DEFAULT'/);
});

test('B4 同平台同身份撞车仍然禁止', () => {
  assert.match(life, /code: 'EGO_PROFILE_CONFLICT'/);
});

test('B5 版本 ≥ 0.21.20', () => {
  const [a, b, c] = String(pkg.version).split('.').map(Number);
  assert.ok(a > 0 || b > 21 || (b === 21 && c >= 20), '版本要 >= 0.21.20，当前 ' + pkg.version);
});

for (const t of tests) {
  try {
    await t.fn();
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
