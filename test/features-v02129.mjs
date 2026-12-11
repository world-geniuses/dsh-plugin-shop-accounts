// features-v02129：ping 的 CORS/CSP 兜底（page.fetch 受页面约束时，退回标签页自己的 URL 再试一次）
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert';

const root = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const egoSrc = fs.readFileSync(path.join(root, '..', 'lib', 'ego.mjs'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, '..', 'package.json'), 'utf8'));

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed += 1; console.log('✓ ' + name); }
  catch (e) { failures.push({ name, err: e }); console.log('✗ ' + name); }
}

// ── A. 兜底实现 ─────────────────────────────────────────────────────────────
test('A1 ping 里把 fetch 收成 doFetch，便于二次调用', () => {
  assert.ok(/const doFetch = async \(u\) => \{/.test(egoSrc), '缺 doFetch 抽头');
  assert.ok(/r = await doFetch\(target\);/.test(egoSrc), '首个 fetch 应走 doFetch(target)');
});

test('A2 命中 CORS/CSP 时用标签页自己的 URL 重试一次', () => {
  assert.ok(/Failed to fetch\|CORS\|Content Security Policy\|blocked/i.test(egoSrc), '缺 CORS 判定');
  assert.ok(/const retry = await doFetch\(before\);/.test(egoSrc), '缺同源重试');
  assert.ok(/if \(retry && !retry\.error\) \{ r = retry; fellBack = true; \}/.test(egoSrc), '重试成功要记 fellBack');
});

test('A3 结果里带 fellBack，便于调用方知道走了兜底', () => {
  assert.ok(/loginWall, fellBack,/.test(egoSrc), 'emit 里缺 fellBack');
});

test('A4 仍然不读 cookie（CORS 修复不引入 getAllCookies）', () => {
  const pingIdx = egoSrc.indexOf("if (op === 'ping')");
  assert.ok(pingIdx > 0, '找不到 ping 分支');
  const tail = egoSrc.slice(pingIdx, pingIdx + 6000);
  assert.ok(tail.indexOf('getAllCookies') < 0, 'ping 分支里不应读整罐 cookie');
});

test('A5 ping 分支的可执行代码里不能出现 \\/ （模板字符串会把它吃成注释）', () => {
  const pingIdx = egoSrc.indexOf("if (op === 'ping')");
  const tail = egoSrc.slice(pingIdx, pingIdx + 6000);
  const code = tail.split('\n').filter((l) => {
    const t = l.trim();
    return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
  }).join('\n');
  assert.ok(code.indexOf('\\/') < 0, 'ping 分支的可执行代码里有 \\/，拼进 runner 会坏');
});

test('A6 版本 ≥ 0.21.29', () => {
  const [maj, min, pat] = String(pkg.version).split('.').map(Number);
  const ok = maj > 0 || min > 21 || (min === 21 && pat >= 29);
  assert.ok(ok, '当前版本 ' + pkg.version);
});

test('A7 keepalive 复用 ping 结论，不需要自己判 CORS', () => {
  const ka = fs.readFileSync(path.join(root, '..', 'lib', 'keepalive.mjs'), 'utf8');
  assert.ok(/pingAlive = Boolean\(/.test(ka), 'keepalive 应仍按 pingAlive 判定');
  assert.ok(ka.indexOf('Failed to fetch') < 0, 'keepalive 不该自己判 CORS');
});

console.log('\n' + (failures.length ? `✗ 失败 ${failures.length} 项 / 共 ${passed + failures.length}` : `✓ 全部通过（${passed} 项）`));
if (failures.length) {
  for (const f of failures) console.log('\n--- ' + f.name + '\n' + (f.err && f.err.stack ? f.err.stack : f.err));
  process.exit(1);
}
