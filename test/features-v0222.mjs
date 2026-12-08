// v0.21.9：样式不再随插件加载顺序变。
// 起因：dsh-plugin-shop-dashboard 也用 sa- 前缀的类名（.sa-btn/.sa-tab/.sa-card/.sa-input/.sa-pill/.sa-hint…），
// 取值还不一样，两边特异性相同 → 谁的 <style> 在 head 里靠后就赢；插件热重载/更新换一次挂载顺序，
// 「账号管理」就换一副样子（按钮从实心变半透明、tab 从胶囊变方角）。修法：所有规则挂到 .sa-root 底下。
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

// ── 从 client.js 里取出真的 CSS 数组和真的 scopeCss，跑真代码 ──
const arrStart = cli.indexOf('[', cli.indexOf('var CSS_RAW = ['));
const arrEnd = cli.indexOf("].join('');", arrStart);
const rawCss = new Function('return ' + cli.slice(arrStart, arrEnd + 1) + ".join('')")();
const fnStart = cli.indexOf('function scopeCss(css) {');
const fnEnd = cli.indexOf('var CSS = scopeCss(CSS_RAW);', fnStart);
const scopeCss = new Function(cli.slice(fnStart, fnEnd) + '\nreturn scopeCss;')();
const scoped = scopeCss(rawCss);

function rules(css) {
  const out = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    out.push({ sels: m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean), body: m[2] });
  }
  return out;
}
const rRaw = rules(rawCss);
const rScoped = rules(scoped);

// 对面插件（dsh-plugin-shop-dashboard）里那几个同名类的取值，抄成常量当夹具
const DASH = [
  '.sa-tab,.sa-btn{height:26px;line-height:24px;padding:0 10px;border-radius:7px;background:transparent;color:inherit;}',
  '.sa-hint{font-size:11.5px;line-height:1.6;}',
  '.sa-card{gap:12px;}',
  '.sa-input{height:26px;padding:0 10px;border-radius:7px;}',
  '.sa-pill{padding:4px 10px;line-height:20px;}',
  '.sa-btn-primary{border-color:rgba(30,173,111,.5);background:rgba(30,173,111,.12);color:var(--sa-accent);}',
  '.sa-empty{display:flex;flex-direction:column;align-items:flex-start;gap:6px;border:1px dashed rgba(127,127,127,.3);}',
].join('\n');

function spec(sel) {
  const ids = (sel.match(/#[\w-]+/g) || []).length;
  const cls = (sel.match(/[.:]\w[\w-]*|\[[^\]]+\]/g) || []).length;
  return ids * 100 + cls * 10;
}
// 极简瀑布：特异性高者胜，同特异性后出现者胜
function winner(prop, cls, sheets) {
  let best = null;
  sheets.forEach((sheet, order) => {
    for (const r of rules(sheet)) {
      for (const s of r.sels) {
        if (s !== cls && s !== '.sa-root ' + cls) continue;
        const m = r.body.match(new RegExp('(?:^|;)\\s*' + prop + ':([^;]+)'));
        if (!m) continue;
        const sp = spec(s);
        if (!best || sp > best.sp || (sp === best.sp && order >= best.order)) best = { v: m[1].trim(), sp, order };
      }
    }
  });
  return best ? best.v : null;
}

check('A1 每条规则都进了 .sa-root 作用域，声明体没被改坏', () => {
  assert.equal(rScoped.length, rRaw.length, '规则条数变了');
  rRaw.forEach((r, i) => {
    assert.equal(rScoped[i].body, r.body, '第 ' + (i + 1) + ' 条声明体被改了');
    assert.equal(rScoped[i].sels.length, r.sels.length, '第 ' + (i + 1) + ' 条逗号分组被改了');
  });
  const bad = rScoped.flatMap((r) => r.sels).filter((s) => s !== '.sa-root' && !s.startsWith('.sa-root '));
  assert.deepEqual(bad, [], '这些选择器没挂作用域：' + bad.slice(0, 4).join(' | '));
  assert.match(scoped, /^\.sa-root\{display:flex/, '.sa-root 自己不该被加前缀');
});

check('A2 关键类都进作用域了', () => {
  const sels = new Set(rScoped.flatMap((r) => r.sels));
  for (const s of ['.sa-root .sa-btn', '.sa-root .sa-tab', '.sa-root .sa-card', '.sa-root .sa-input',
    '.sa-root .sa-pill', '.sa-root .sa-hint', '.sa-root .sa-btn-primary', '.sa-root .sa-toast',
    '.sa-root .sa-empty']) assert.ok(sels.has(s), '缺少作用域规则：' + s);
});

check('B1 旧写法确实会随插入顺序翻转（复现问题）', () => {
  const cases = [['.sa-btn', 'padding'], ['.sa-tab', 'border-radius'], ['.sa-card', 'gap'],
    ['.sa-hint', 'font-size'], ['.sa-pill', 'padding'], ['.sa-btn-primary', 'background']];
  const flips = cases.filter(([cls, prop]) => winner(prop, cls, [rawCss, DASH]) !== winner(prop, cls, [DASH, rawCss]));
  assert.ok(flips.length >= 5, '应当至少 5 个属性会翻转，实际 ' + flips.length);
});

check('B2 加了作用域之后，两种插入顺序取值一致且都是本插件的值', () => {
  const cases = [
    ['.sa-btn', 'padding', '6px 12px'], ['.sa-btn', 'border-radius', '8px'], ['.sa-btn', 'height', 'auto'],
    ['.sa-tab', 'padding', '5px 13px'], ['.sa-tab', 'border-radius', '999px'],
    ['.sa-input', 'padding', '7px 10px'], ['.sa-input', 'height', 'auto'],
    ['.sa-card', 'gap', '10px'], ['.sa-hint', 'font-size', '11px'], ['.sa-pill', 'padding', '2px 9px'],
    ['.sa-btn-primary', 'background', '#2f9e5f'], ['.sa-empty', 'display', 'block'],
  ];
  for (const [cls, prop, want] of cases) {
    const ab = winner(prop, cls, [scoped, DASH]);
    const ba = winner(prop, cls, [DASH, scoped]);
    assert.equal(ab, want, cls + ' ' + prop + ' 先插时是 ' + ab + '，应为 ' + want);
    assert.equal(ba, want, cls + ' ' + prop + ' 后插时是 ' + ba + '，应为 ' + want);
  }
});

check('C1 对方声明了、这边没写的属性显式回写', () => {
  assert.ok(scoped.includes('.sa-root .sa-btn,.sa-root .sa-tab{height:auto;line-height:inherit;}'), '缺 btn/tab 的高度回写');
  assert.ok(scoped.includes('.sa-root .sa-input{height:auto;}'), '缺 input 高度回写');
  assert.ok(scoped.includes('.sa-root .sa-empty{display:block;border:0;border-radius:0;gap:0;}'), '缺空状态回写');
  // 选中态：对方 `.sa-tab[data-on="1"]{color:var(--sa-accent)}`（0,2,0）跟本插件 `.sa-root .sa-tab` 打平，
  // 不回写 color 的话「全部」两个字会在灰/绿之间换。
  assert.ok(scoped.includes('color:inherit;'), '缺选中态 color 回写');
  assert.ok(scoped.includes('.sa-root .sa-btn:active,.sa-root .sa-tab:active,.sa-root .sa-pill:active{transform:none;}'),
    '缺 transform 回写（状态反馈只许改颜色）');
});

check('C2 client.js 走的是 scopeCss(CSS_RAW)，不是裸 CSS', () => {
  assert.ok(cli.includes('function scopeCss(css) {'), '缺 scopeCss');
  assert.ok(cli.includes('var CSS = scopeCss(CSS_RAW);'), 'CSS 没经过作用域处理');
  assert.ok(cli.includes("if (same && same.textContent === CSS) return;"), '同样内容仍不该重插 style');
});

check('D1 版本不低于 0.21.9', () => {
  const v = String(pkg.version || '').split('.').map(Number);
  assert.ok(v[0] > 0 || v[1] > 21 || (v[1] === 21 && v[2] >= 9), '版本还是旧的：' + pkg.version);
});

console.log('\n' + (fail ? 'FAIL ' : 'PASS ') + pass + ' passed, ' + fail + ' failed');
if (fail) process.exit(1);
