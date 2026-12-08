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

check('A1 一件式按钮存在', () => {
  assert.ok(cli.includes("'一键检测'"), '缺「一键检测」文案');
  assert.ok(cli.includes("'一键登录'"), '缺「一键登录」文案');
  assert.ok(cli.includes('检测中 ' + "' + bulkMsg"), '检测按钮没有进度');
  assert.ok(cli.includes('登录中 ' + "' + bulkMsg"), '登录按钮没有进度');
});

check('A2 批量执行器存在且串行', () => {
  assert.ok(cli.includes('function bulkRun(kind)'), '缺 bulkRun');
  assert.ok(cli.includes('var step = function (i) {'), '没有逐条推进的 step');
  assert.ok(cli.includes('step(i + 1);'), 'step 没有递归推进（不是串行）');
  assert.ok(cli.includes("if (bulk) return null;"), '并发时没有互斥');
});

check('A3 检测/登录各自打到正确的接口', () => {
  assert.ok(cli.includes("'/accounts/' + encodeURIComponent(a.id) + '/silent-check'"), '检测没走 silent-check');
  assert.ok(cli.includes("'/accounts/' + encodeURIComponent(a.id) + '/autologin'"), '登录没走 autologin');
});

check('A4 买家账号被排除', () => {
  assert.ok(cli.includes("return a && a.accountType !== 'buyer';"), '没有把买家账号排除');
});

check('A5 登录结果按返回码分类', () => {
  // v0.21.11 起这些「不该算失败」的返回码收在一行正则里判，不再逐个 `code === '…'` 比较。
  assert.ok(/NO_PASSWORD\|NO_LOGIN_NAME\|LOGIN_MODE_MANUAL\|UNSUPPORTED_PLATFORM/.test(cli), '缺 unsupported / 扫码 / 无密码的跳过分类');
  assert.ok(cli.includes('LOGIN_METHOD_UNSUPPORTED'), '缺登录方式不支持分类');
  assert.ok(cli.includes('DECLINED'), '缺用户取消分类');
});

check('B1 版本不低于 0.21.6', () => {
  const v = String(pkg.version || '').split('.').map(Number);
  assert.ok(v[0] > 0 || v[1] > 21 || (v[1] === 21 && v[2] >= 6), '版本还是旧的：' + pkg.version);
});

console.log('\n' + (fail ? 'FAIL ' : 'PASS ') + pass + ' passed, ' + fail + ' failed');
console.log('通过（' + pass + ' 项）');
if (fail) process.exit(1);
