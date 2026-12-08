// v0.21.10：账号列表要「一面显示完」+ 店铺名列收窄。
// 起因两件：① 用户截图里「调试端口」还在、右边的「操作」列被挤到屏幕外，窄面板下整表横向滚动；
// ② scopeCss 把 `@container (max-width:…)` 也当选择器加了 `.sa-root` 前缀，条件组变成非法规则被浏览器整块丢掉，
//    于是窄面板的「收列」逻辑从来没生效过——这也是表格撑出屏幕的直接原因。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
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

const arrStart = cli.indexOf('[', cli.indexOf('var CSS_RAW = ['));
const arrEnd = cli.indexOf("].join('');", arrStart);
const rawCss = new Function('return ' + cli.slice(arrStart, arrEnd + 1) + ".join('')")();
const fnStart = cli.indexOf('function scopeCss(css) {');
const fnEnd = cli.indexOf('var CSS = scopeCss(CSS_RAW);', fnStart);
const scopeCss = new Function(cli.slice(fnStart, fnEnd) + '\nreturn scopeCss;')();
const scoped = scopeCss(rawCss);

// 把一条规则体拆成「属性 → 值」
function decls(body) {
  const out = {};
  for (const m of String(body).matchAll(/([a-z-]+)\s*:\s*([^;]+)/g)) out[m[1]] = m[2].trim();
  return out;
}
// 找第一条选择器里含 needle 的规则（只在最内层规则里找）
function rule(sel) {
  const want = [sel, '.sa-root ' + sel];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(scoped))) {
    const sels = m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' '));
    if (sels.some((s) => want.includes(s))) return { sels, d: decls(m[2]), body: m[2] };
  }
  return null;
}
// @container 块的正文（按花括号配对截）
function atBlock(head) {
  const i = scoped.indexOf(head);
  if (i < 0) return null;
  const open = scoped.indexOf('{', i);
  let depth = 1;
  let j = open + 1;
  while (j < scoped.length && depth > 0) {
    if (scoped[j] === '{') depth += 1;
    else if (scoped[j] === '}') depth -= 1;
    j += 1;
  }
  return scoped.slice(open + 1, j - 1);
}

check('A1 条件组原样保留，没被当成选择器加前缀', () => {
  assert.ok(scoped.includes('@container (max-width:860px){'), '缺 860 档条件组');
  assert.ok(scoped.includes('@container (max-width:620px){'), '缺 620 档条件组');
  assert.ok(!/\.sa-root\s*@(container|media)/.test(scoped), '条件组前面还是被挂了 .sa-root，浏览器会整块丢掉');
  // 条件组里面的规则照样要进作用域
  const inner = atBlock('@container (max-width:860px)');
  assert.ok(inner && inner.includes('.sa-root .sa-c-port{display:none;}'), '860 档里没有收掉端口列');
  assert.ok(inner && /\.sa-root \.sa-rowhead,\.sa-root \.sa-row\{/.test(inner), '860 档里的行网格没进作用域');
});

check('A2 行网格没有任何固定最小宽度（撑出屏幕的根因）', () => {
  const base = rule('.sa-rowhead');
  assert.ok(base, '找不到 .sa-rowhead 规则');
  assert.ok(!/min-width:\s*[1-9]/.test(base.body), '还在写死 min-width：' + base.body);
  assert.ok(/min-width:\s*0/.test(base.body), '缺 min-width:0');
  // 所有列都得能收（minmax(0, …fr)），否则内容一长又把行撑宽
  const cols = base.d['grid-template-columns'];
  assert.ok(cols, '缺 grid-template-columns');
  const fixed = (cols.match(/(\d+)px/g) || []).map((s) => parseInt(s, 10));
  assert.ok(fixed.length <= 3, '固定像素列太多：' + cols);
  assert.ok(fixed.every((n) => n <= 130), '有列固定得太宽，别的列会被挤：' + cols);
  assert.ok(cols.includes('minmax(0,1.25fr)'), '店铺名列没收到 1.25fr：' + cols);
});

check('A3 两档窄布局都会收掉端口列、并缩小操作按钮', () => {
  for (const head of ['@container (max-width:860px)', '@container (max-width:620px)']) {
    assert.ok(atBlock(head), '缺条件组 ' + head);
  }
  const narrow = atBlock('@container (max-width:620px)');
  assert.ok(narrow.includes('.sa-root .sa-rowbtns .sa-btn{'), '620 档没缩操作按钮，窄屏还是会挤');
  assert.ok(narrow.includes('.sa-root .sa-port-inline{display:inline;}') ||
    atBlock('@container (max-width:860px)').includes('.sa-root .sa-port-inline{display:inline;}'),
  '端口没并到店铺名下面那行');
});

check('A4 状态文字能省略，不会顶破单元格', () => {
  const s = rule('.sa-status');
  assert.ok(s, '找不到 .sa-status');
  assert.ok(/min-width:\s*0/.test(s.body), '状态列缺 min-width:0');
  assert.ok(rule('.sa-status>span:last-child'), '状态文字没有 ellipsis');
});

check('A5 scopeCss 仍然给每条普通规则加前缀（没被这轮改坏）', () => {
  assert.ok(scoped.includes('.sa-root .sa-btn{'), '普通规则丢了作用域');
  assert.ok(!/^\s*\.sa-btn\{/.test(scoped.replace(/\s+/g, ' ').trim()), '有规则漏出作用域');
  assert.ok(scoped.includes('.sa-root{display:flex'), '.sa-root 自己不该被加前缀');
});

check('B1 版本不低于 0.21.10', () => {
  const v = String(pkg.version || '').split('.').map(Number);
  assert.ok(v[0] > 0 || v[1] > 21 || (v[1] === 21 && v[2] >= 10), '版本还是旧的：' + pkg.version);
});

console.log('\n' + (fail ? 'FAIL ' : 'PASS ') + pass + ' passed, ' + fail + ' failed');
if (fail) process.exit(1);
