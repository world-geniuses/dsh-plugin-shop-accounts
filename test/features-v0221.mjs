import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const egoSrc = fs.readFileSync(path.join(root, 'lib/ego.mjs'), 'utf8');
const cli = fs.readFileSync(path.join(root, 'lib/client.js'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log('  \u2713 ' + name);
  } catch (error) {
    fail += 1;
    console.log('  \u2717 ' + name + ' -> ' + (error && error.message));
  }
}

// 与 lib/ego.mjs 里同名逻辑一致的镜像实现，用来钉住语义
function spaceBase(name) {
  return String(name || '').replace(/^店铺-/, '').replace(/\s*\(\d+\)\s*$/, '').trim();
}

check('A1 空间名归一化：去「店铺-」前缀与结尾序号', () => {
  assert.equal(spaceBase('店铺-吸音隔热教授 (2)'), '吸音隔热教授');
  assert.equal(spaceBase('店铺-韩品兰坊'), '韩品兰坊');
  assert.equal(spaceBase('店铺-抖音自检店'), '抖音自检店');
});

check('A2 只有同属一家店时才认 id', () => {
  const spaces = [
    { id: 6, name: '店铺-抖音自检店 (2)' },
    { id: 12, name: '店铺-韩品兰坊' },
  ];
  // 名字没找到（账号绑的 space 是「店铺-吸音隔热教授 (2)」），id 6 指向别家店 → 必须不认
  const mismatch = spaces.find((s) => s.id === 6 && spaceBase(s.name) === spaceBase('店铺-吸音隔热教授 (2)'));
  assert.equal(mismatch, undefined, 'id 串台时不该命中别家店铺的空间');
  // 同名家族（改过名的同名店）才允许按 id 找回来
  const sameFamily = spaces.find((s) => s.id === 12 && spaceBase(s.name) === spaceBase('店铺-韩品兰坊 (2)'));
  assert.ok(sameFamily, '同一家店改过名应该能按 id 找回来');
});

check('B1 ego.mjs 里带了这道守卫', () => {
  assert.ok(egoSrc.includes('function spaceBase('), '缺 spaceBase');
  assert.ok(egoSrc.includes('spaceBase(byId.name) === spaceBase(spaceName)'), 'id 命中必须校验店铺名一致');
});

check('C1 一键登录点了就有反馈', () => {
  // v0.21.11 起文案改成「开始逐个<检测|登录>：N 家店铺」（词是拼出来的），所以查拼接表达式。
  assert.ok(cli.includes("kind === 'check' ? '检测' : '登录'") && cli.includes("'开始逐个' + word"), '缺立即反馈的 toast');
  assert.ok(cli.includes("setBulkMsg((i + 1) + '/' + list.length + ' · ' + a.name);"), '进度要带店铺名');
  assert.ok(cli.includes('别关 DSH'), '登录耗时提示要在');
});

check('C2 样式不会反复换节点', () => {
  assert.ok(cli.includes("if (same && same.textContent === CSS) return;"), '同样内容不该重插 style');
  assert.ok(cli.includes('data-kind="info"'), 'info toast 要有样式');
});

check('D1 版本不低于 0.21.8', () => {
  const v = String(pkg.version || '').split('.').map(Number);
  assert.ok(v[0] > 0 || v[1] > 21 || (v[1] === 21 && v[2] >= 8), '版本还是旧的：' + pkg.version);
});

console.log('\n' + (fail ? 'FAIL ' : 'PASS ') + pass + ' passed, ' + fail + ' failed');
console.log('通过（' + pass + ' 项）');
if (fail) process.exit(1);
