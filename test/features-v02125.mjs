import assert from 'node:assert/strict';
import fs from 'node:fs';

const ROOT = 'D:/dycopy/dsh-plugin-shop-accounts/';
const egoSrc = fs.readFileSync(ROOT + 'lib/ego.mjs', 'utf8');
const lifeSrc = fs.readFileSync(ROOT + 'lib/ego-lifecycle.mjs', 'utf8');
const pkg = JSON.parse(fs.readFileSync(ROOT + 'package.json', 'utf8'));

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed += 1; process.stdout.write('  \u2713 ' + name + '\n'); } catch (e) {
    failures.push({ name, err: e });
    process.stdout.write('  \u2717 ' + name + '\n');
  }
}

// 从源码里抠函数体（配平花括号）
function grab(src, head) {
  const i = src.indexOf(head);
  assert.ok(i >= 0, '找不到 ' + head);
  let d = 0; let started = false;
  for (let k = i; k < src.length; k++) {
    const ch = src[k];
    if (ch === '{') { d += 1; started = true; }
    else if (ch === '}') { d -= 1; if (started && d === 0) return src.slice(i, k + 1); }
  }
  throw new Error('配平失败 ' + head);
}

test('A1 同名但不同 profile 的空间不能复用（sameProfile 过滤）', () => {
  const fn = grab(egoSrc, 'function sameProfile(entry, profileId)');
  assert.match(fn, /if \(!want\) return true/);
  assert.match(fn, /if \(!have\) return true/);
  assert.match(fn, /return have === want/);
  const sameProfile = eval('(' + fn + ')');
  assert.equal(sameProfile({ profileId: 'Profile 3' }, 'Profile 5'), false, '别的配置必须过滤掉');
  assert.equal(sameProfile({ profileId: 'Profile 5' }, 'Profile 5'), true);
  assert.equal(sameProfile({ profileId: 'Profile 3' }, ''), true, '没指定配置时保持老行为');
  assert.equal(sameProfile({}, 'Profile 5'), true, 'ego 没报配置时放行');
});

test('A2 findEntry 按名字找空间时要带上 profileId', () => {
  const fn = grab(egoSrc, 'async function findEntry(spaceName, spaceId, profileId)');
  assert.match(fn, /s\.name === spaceName && sameProfile\(s, profileId\)/);
  assert.match(fn, /String\(s\.id\) === String\(spaceId\) && sameProfile\(s, profileId\)/);
});

test('A3 open 时按配置过滤；close / handoff 不过滤（要关的正是旧配置那扇窗）', () => {
  assert.match(egoSrc, /const profileFilter = \(op === 'close' \|\| op === 'handoff'\) \? '' : P\.profileId;/);
  assert.match(egoSrc, /await findEntry\(spaceName, P\.spaceId, profileFilter\)/);
});

test('A4 备用窗口名用「去掉编号」的基名，避免叠编号', () => {
  assert.ok(egoSrc.includes("const altBase = String(spaceName).replace(/(\\s*\\(\\d+\\))+$/, '').trim() || spaceName;"), '找不到 altBase');
  assert.ok(egoSrc.includes("const alt = altBase + ' (' + i + ')';"), '备用名没用基名');
  // 编号会叠两层（ego 自己补的），认店时必须把所有 "(n)" 都剥掉
  assert.ok(egoSrc.includes("String(name || '').replace(/^店铺-/, '').replace(/(\\s*\\(\\d+\\))+$/, '').trim()"), 'spaceBase 没剥完编号');
  assert.ok(egoSrc.includes("const strip = (s) => norm(s).replace(/(\\(\\d+\\))+$/, '');"), 'readcookies 的 strip 没剥完编号');
});

test('A5 readcookies 也只认本配置里的同名窗口', () => {
  const fn = grab(egoSrc, "if (op === 'readcookies') {");
  assert.match(fn, /sameProfile\(s, P\.profileId\)/);
});

test('B1 resolveOpenedSpace 支持 profileId 过滤', () => {
  const fn = grab(lifeSrc, 'async function resolveOpenedSpace(name, spaceId, profileId)');
  assert.match(fn, /const inProfile = \(s\) =>/);
  assert.match(fn, /spaces = \(\(listed && listed\.spaces\) \|\| \[\]\)\.filter\(inProfile\)/);
  assert.match(lifeSrc, /resolveOpenedSpace\(r\.space \|\| space, r\.spaceId, profileId\)/);
});

test('B2 打开后顺手关掉旧配置里的同名窗口', () => {
  assert.match(lifeSrc, /await closeStaleProfileWindows\(account, profileId, real\.name\)/);
  const fn = grab(lifeSrc, 'async function closeStaleProfileWindows(account, profileId, keepName)');
  assert.match(fn, /if \(!\/\^agent\/\.test\(String\(s\.ownership \|\| ''\)\)\) continue;/, '归用户的窗口不许动');
  assert.match(fn, /if \(String\(s\.profileId \|\| ''\) && String\(s\.profileId\) === String\(profileId \|\| ''\)\) continue;/, '本配置的窗口不动');
  assert.match(fn, /await egoClose\(\{ space: String\(s\.name\), spaceId: Number\(s\.id\) \|\| 0 \}\)/);
  assert.match(fn, /ego-open-close-stale-failed/);
});

test('C1 版本号 >= 0.21.25', () => {
  const [a, b, c] = pkg.version.split('.').map(Number);
  assert.ok(a > 0 || b > 21 || (b === 21 && c >= 25), '版本号没提：' + pkg.version);
});

console.log('\n' + (failures.length ? '\u2717 失败 ' + failures.length + ' 项 / 共 ' + (passed + failures.length) : '\u2713 全部通过（' + passed + ' 项）'));
if (failures.length) {
  for (const f of failures) console.log('\n--- ' + f.name + '\n' + (f.err && f.err.stack ? f.err.stack : f.err));
  process.exit(1);
}
