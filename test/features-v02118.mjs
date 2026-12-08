/**
 * features-v02118.mjs —— v0.21.18：窗口开完把**真实**的名字 / id 记下来
 *
 * 用户问（原话）：「可是是他自己开的啊」—— pdd 那家店的窗口确实是插件 2026-11-30 自己开的，
 * 但当时记下的是 `egoSpaceId: 6`（= 抖音自检店的窗口）和空的 `egoProfile`，
 * 于是后来「检测」按 id 找不到自己开的窗口，还说「还没分配 profile」。
 *
 * 这次把写回改成：开完回读 ego 的空间列表，名字/id 以清单为准；
 * 名字对不上就把 id 清 0，绝不按一个错的 id 去读别人家的窗口。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const pkg = JSON.parse(read('package.json'));
const lifeSrc = read('lib/ego-lifecycle.mjs');

const src = (() => {
  const start = lifeSrc.indexOf('async function resolveOpenedSpace(');
  assert.ok(start > 0, '要有 resolveOpenedSpace');
  let i = lifeSrc.indexOf('{', start);
  let depth = 0;
  for (; i < lifeSrc.length; i += 1) {
    if (lifeSrc[i] === '{') depth += 1;
    else if (lifeSrc[i] === '}') {
      depth -= 1;
      if (depth === 0) return lifeSrc.slice(start, i + 1);
    }
  }
  throw new Error('resolveOpenedSpace 没闭合');
})();

const factory = new Function('egoList', 'return (' + src + ');');
const make = (spaces) => factory(async () => ({ ok: true, spaces }));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
let passed = 0;
const failures = [];

const SPACES = [
  { id: 6, name: '店铺-抖音自检店' },
  { id: 8, name: '店铺-韩品兰坊' },
  { id: 9, name: '店铺-吸音隔热教授 (2)' },
];

test('A1 名字一字不差就用清单里的 id', async () => {
  const r = await make(SPACES)('店铺-韩品兰坊', null);
  assert.deepEqual(r, { name: '店铺-韩品兰坊', id: 8 });
});

test('A2 ego 给窗口编了号（(2)）也能认出来，并拿到真 id', async () => {
  const r = await make(SPACES)('店铺-吸音隔热教授', 0);
  assert.deepEqual(r, { name: '店铺-吸音隔热教授 (2)', id: 9 });
});

test('A3 记着的 id 指向别人家的窗口时不许认（会读错店）', async () => {
  const r = await make(SPACES)('店铺-吸音隔热教授', 6);
  assert.equal(r.id, 9, '要给回自己那扇窗口的 id，不是 6');
  assert.equal(r.name, '店铺-吸音隔热教授 (2)');
});

test('A4 清单里没有这家店：id 清 0，下次按名字重认', async () => {
  const r = await make(SPACES)('店铺-抖店', 7);
  assert.deepEqual(r, { name: '店铺-抖店', id: 0 });
});

test('A5 读清单失败也不抛错（打开本身已经成功了）', async () => {
  const fn = new Function('egoList', 'return (' + src + ');')(async () => { throw new Error('boom'); });
  const r = await fn('店铺-抖店', 7);
  assert.deepEqual(r, { name: '店铺-抖店', id: 0 });
});

test('A6 同名多个（(2)/(3)）时，优先 id 命中的那个', async () => {
  const spaces = [
    { id: 9, name: '店铺-吸音隔热教授 (2)' },
    { id: 11, name: '店铺-吸音隔热教授 (3)' },
  ];
  const r = await make(spaces)('店铺-吸音隔热教授', 11);
  assert.equal(r.id, 11);
  assert.equal(r.name, '店铺-吸音隔热教授 (3)');
});

test('B1 打开流程写回的是回读到的名字/id，不是 task 上猜的', () => {
  assert.match(lifeSrc, /const real = await resolveOpenedSpace\(r\.space \|\| space, r\.spaceId, profileId\)/);
  assert.match(lifeSrc, /egoSpace: real\.name/);
  assert.match(lifeSrc, /egoSpaceId: real\.id/);
  assert.doesNotMatch(lifeSrc, /egoSpaceId: Number\(r\.spaceId\) \|\| 0/, 'task 上的 id 不能直接写库');
});

test('B2 runtime 里的窗口名也跟着用回读值', () => {
  assert.match(lifeSrc, /setRuntime\(account\.id, \{ egoSpace: real\.name, egoProfile: profileId/);
});

test('B4 列表里没绑 profile 时，徽标文案要说清「打开时自动分配」', () => {
  const cli = read('lib/client.js');
  assert.match(cli, /未分配（打开时自动分配）/, '不能只写「未分配 profile」——会被当成故障');
  assert.doesNotMatch(cli, /'未分配 profile'/, '旧文案要换掉');
});

test('B3 版本 ≥ 0.21.18', () => {
  const [a, b, c] = String(pkg.version).split('.').map(Number);
  assert.ok(a > 0 || b > 21 || (b === 21 && c >= 18), '版本要 >= 0.21.18，当前 ' + pkg.version);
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
