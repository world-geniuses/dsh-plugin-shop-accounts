// v0.21.11 特性：①定时采集列左对齐（不再“歪”）；②一键登录把代填结论写回账号记录、
// 提交后复核登录态、需要人过验证码时说清楚是哪家店。
//
// 这些逻辑一半在服务端（routes.mjs 的两个函数）、一半在前端（client.js 的 bulkRun），
// 所以这里不重启插件，直接从源码里把真函数抠出来、配桩跑：
//   - recordLoginOutcome / confirmLoginAfterAutologin：改状态、复核登录态的真逻辑；
//   - bulkRun 的结果解析：按源码断言关键分支（前端无法在 node 里渲染）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ✓ ' + name); } else { fail += 1; console.log('  ✗ ' + name + (extra ? '  ' + extra : '')); }
}

/** 从源码里抠一个具名函数（先配平参数括号，再配平函数体花括号），返回它的源码文本。 */
function grabFunction(src, name) {
  const head = src.indexOf('function ' + name + '(');
  if (head < 0) throw new Error('找不到函数 ' + name);
  // 前面的 `async ` 也算函数的一部分 —— 否则抠出来的函数体里有 await，new Function 直接语法错。
  const start = src.slice(Math.max(0, head - 6), head) === 'async ' ? head - 6 : head;
  // 参数表：从第一个 '(' 配平到对应的 ')'（参数里可能有 { attempts = 6 } 这种解构默认值）
  let i = src.indexOf('(', start);
  let pdepth = 0;
  for (; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '(') pdepth += 1;
    else if (ch === ')') {
      pdepth -= 1;
      if (pdepth === 0) break;
    }
  }
  // 函数体
  let j = src.indexOf('{', i);
  let depth = 0;
  for (; j < src.length; j += 1) {
    const ch = src[j];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, j + 1);
    }
  }
  throw new Error('函数 ' + name + ' 花括号不配对');
}

const routesSrc = fs.readFileSync(path.join(ROOT, 'lib/server/routes.mjs'), 'utf8');
const clientSrc = fs.readFileSync(path.join(ROOT, 'lib/client.js'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

// ── A. recordLoginOutcome：把代填结论写回账号记录 ───────────────────────────
console.log('A. recordLoginOutcome 写回状态');
{
  const fnSrc = grabFunction(routesSrc, 'recordLoginOutcome');
  const patches = [];
  const make = (throwOnPatch) => new Function('patchAccount', 'checkPatch', 'appendDebug', fnSrc + '\nreturn recordLoginOutcome;')(
    (id, patch) => {
      patches.push({ id, patch });
      if (throwOnPatch) throw new Error('patch 爆炸');
      return { id, ...patch };
    },
    // 与 lib/identity/login-check.mjs 的 checkPatch 同语义（ok:false 不覆盖结论）
    (check, at) => (check && check.ok === false
      ? { lastCheckAt: at, lastCheckError: String(check.reason || check.error || '检测失败') }
      : { lastCheck: check, lastCheckAt: at, lastCheckError: '', ...(check && check.loggedIn ? { lastLoginAt: at } : {}) }),
    () => {},
  );

  const run = make(false);
  patches.length = 0;
  run({ id: 'a' }, { code: 'AUTOLOGIN_OK', loggedIn: true, evidence: 'cookie:unb', reason: '命中身份 cookie' });
  ok('成功 → lastCheck.loggedIn=true', patches.length === 1 && patches[0].patch.lastCheck && patches[0].patch.lastCheck.loggedIn === true, JSON.stringify(patches));
  ok('成功 → pendingLogin 清掉', patches.length === 1 && patches[0].patch.pendingLogin === false);
  ok('成功 → 写 lastLoginAt', patches.length === 1 && typeof patches[0].patch.lastLoginAt === 'string');
  ok('成功 → 不残留 lastCheckError', patches.length === 1 && patches[0].patch.lastCheckError === '');

  patches.length = 0;
  run({ id: 'b' }, { code: 'AUTOLOGIN_NEEDS_USER', loggedIn: false, hasCaptcha: true, hint: '页面有验证码/风控' });
  ok('要验证码 → pendingLogin=true（界面显示“等待登录”）', patches.length === 1 && patches[0].patch.pendingLogin === true);
  ok('要验证码 → 原因写进 lastCheckError', patches.length === 1 && /验证码/.test(patches[0].patch.lastCheckError || ''));

  patches.length = 0;
  run({ id: 'c' }, { code: 'AUTOLOGIN_NEEDS_USER', loggedIn: false, slider: { dragged: true } });
  ok('滑块没过也算需要人工（pendingLogin=true）', patches.length === 1 && patches[0].patch.pendingLogin === true);

  patches.length = 0;
  run({ id: 'd' }, { code: 'AUTOLOGIN_BAD_CREDENTIALS', loggedIn: false, error: '账号或密码不正确（站点提示）' });
  ok('密码错 → 不标等待登录，原因写清楚', patches.length === 1 && patches[0].patch.pendingLogin === false && /密码/.test(patches[0].patch.lastCheckError || ''));

  patches.length = 0;
  run({ id: 'e' }, { code: 'AUTOLOGIN_NO_PASSWORD', loggedIn: false });
  ok('没有可代填密码 → 一个字都不改', patches.length === 0);

  patches.length = 0;
  let threw = false;
  try { make(true)({ id: 'f' }, { code: 'AUTOLOGIN_OK', loggedIn: true }); } catch (e) { threw = true; }
  ok('回写失败不会把登录结果弄崩（异常被吞）', threw === false);
}

// ── B. confirmLoginAfterAutologin：提交后复核登录态 ─────────────────────────
console.log('B. confirmLoginAfterAutologin 提交后复核');
{
  const fnSrc = grabFunction(routesSrc, 'confirmLoginAfterAutologin');
  const make = (probes) => {
    let calls = 0;
    const fn = new Function('sleep', 'quickLoginState', fnSrc + '\nreturn confirmLoginAfterAutologin;')(
      async () => {},
      async () => {
        const v = probes[Math.min(calls, probes.length - 1)];
        calls += 1;
        return v === undefined ? null : v;
      },
    );
    return { fn, count: () => calls };
  };

  const already = await make([null]).fn({ id: 'a' }, { code: 'AUTOLOGIN_OK', loggedIn: true });
  ok('本来就登录成功 → 不额外探测', already.loggedIn === true);

  const h = make([null, null, { evidence: 'cookie:unb', reason: '命中身份 cookie' }]);
  const late = await h.fn({ id: 'a' }, { code: 'AUTOLOGIN_NEEDS_USER', loggedIn: false, hint: '需要人工' }, { attempts: 5, gapMs: 1 });
  ok('晚几秒才登录上 → 结论改判成功', late.loggedIn === true && late.code === 'AUTOLOGIN_OK', JSON.stringify(late && late.code));
  ok('晚登录 → needsUser=false', late.needsUser === false);
  ok('晚登录 → 记下复核耗时', late.confirmedAfterMs === 3);
  ok('晚登录 → 提示改成“已登录成功”', /登录成功/.test(late.hint || ''));

  const never = make([null, null, null, null, null]);
  const still = await never.fn({ id: 'a' }, { code: 'AUTOLOGIN_NEEDS_USER', loggedIn: false }, { attempts: 3, gapMs: 1 });
  ok('一直没登录上 → 原样返回（不冒充成功）', still.code === 'AUTOLOGIN_NEEDS_USER' && still.loggedIn === false);

  const bad = make([{ evidence: 'x' }]);
  const badOut = await bad.fn({ id: 'a' }, { code: 'AUTOLOGIN_BAD_CREDENTIALS', loggedIn: false }, { attempts: 3, gapMs: 1 });
  ok('密码错 → 不浪费时间去复核', bad.count() === 0 && badOut.code === 'AUTOLOGIN_BAD_CREDENTIALS');
}

// ── C. 一键登录按真结果分类（前端源码断言）──────────────────────────────────
console.log('C. 一键登录的结果解析');
{
  const at = clientSrc.indexOf('function bulkRun(kind)');
  const body = clientSrc.slice(at, clientSrc.indexOf('function act(account', at));
  ok('读的是 r.result 而不是顶层 r.ok', /var res = \(r && r\.result\) \|\| \{\};/.test(body));
  ok('按 loggedIn 判成功（不再看 r.ok）', /res\.loggedIn === true \|\| code === 'AUTOLOGIN_OK'/.test(body));
  ok('已登录单独计“跳过”', /AUTOLOGIN_ALREADY_LOGGED_IN' \|\| \(r && r\.skipped\)/.test(body));
  ok('需要验证码单独计数', /needs\.push\(/.test(body) && /AUTOLOGIN_NEEDS_USER' \|\| res\.hasCaptcha/.test(body));
  ok('汇总里有“需人工验证”一项', /需人工验证/.test(body));
  ok('点名要人过验证码的店铺', /需要人工过验证码：/.test(body));
  ok('失败原因最多带回 3 条', /reasons\.slice\(0, 3\)/.test(body));
  ok('每家跑完刷新列表', /load\(true\);\s*\n\s*step\(i \+ 1\)/.test(body));
}

// ── D. 定时采集列居中（用户口径：表头四个字和下面要对应上） ──────────────────
console.log('D. 定时采集列对齐');
{
  ok('schedcell 居中', /'\.sa-schedcell\{display:flex;flex-direction:column;align-items:center;gap:4px;\}'/.test(clientSrc));
  ok('表头也居中', /'\.sa-c-sched\{text-align:center;\}'/.test(clientSrc));
  ok('不再是一边左对齐一边居中', !/\.sa-schedcell\{[^}]*align-items:flex-start/.test(clientSrc));
}

// ── E. 接线与版本 ──────────────────────────────────────────────────────────
console.log('E. 接线与版本');
{
  ok('autologin 路由用了复核', /confirmLoginAfterAutologin\(account,/.test(routesSrc));
  ok('autologin 路由把结论写回记录', /recordLoginOutcome\(account, result\)/.test(routesSrc));
  ok('“去登录”那条路也写回', /recordLoginOutcome\(account, out\)/.test(routesSrc));
  ok('版本 ≥ 0.21.11', /^0\.21\.(1[0-9]|[2-9][0-9])$|^0\.2[2-9]\./.test(pkg.version), pkg.version);
}

console.log('\n' + (fail ? 'FAIL ' : 'PASS ') + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
