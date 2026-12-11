/**
 * v0.20.29 自检：ego lite 升级后 CLI 找不到 —— 界面点 ego lite 却仍标 Chrome。
 *
 * 现场：设置页点 ego lite 那一行提示「已切到 ego lite」，但「默认」徽标还停在 Chrome、
 * ego lite 自己写着「未设为默认」。
 *
 * 根因：本机 ego lite 从 0.6.2.8 升级到 0.6.2.10 后，
 *   `%USERPROFILE%\.local\share\ego\active_version_dir` 这条链接仍指向旧的 `Application\0.6.2.8`，
 * 而实际主程序在 `Application\0.6.2.10\ego-browser.exe`。
 *   `resolveEgoCli()` 只看固定位置 → 返回 null → `backendFor()` 认为「没装 ego lite」退回 chrome
 *   → `/browser-scan` 按解析后的后端标记，于是 Chrome 仍是「使用中」。
 *
 * 做法：`egoCliCandidates()` 先扫安装目录下的版本子目录（版本最高的在前），
 *   固定链接只作兜底；这样升级/换版本目录后依然能找到 CLI。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\//, '')), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const changelog = read('CHANGELOG.md');
const readme = read('README.md');
const pkg = JSON.parse(read('package.json'));

const platform = await import(pathToFileURL(path.join(ROOT, 'lib/platform/win32.mjs')).href);
const ego = await import(pathToFileURL(path.join(ROOT, 'lib/ego.mjs')).href);

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  ✓ ' + name);
  } catch (err) {
    failures.push({ name, err });
    console.log('  ✗ ' + name);
    console.log('      ' + (err && err.message ? err.message : String(err)));
  }
}

function versionAtLeast(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return true;
}

console.log('\nv0.20.29 ego lite CLI 位置（升级后仍能找到）');

await test('A1 egoCliVersionDirs() 按版本从新到旧列出版本目录里的主程序', async () => {
  const tmp = path.join(os.tmpdir(), 'shop-accounts-v0229-' + Date.now());
  try {
    const appDir = path.join(tmp, 'Application');
    for (const v of ['0.6.2.8', '0.6.2.10', '0.7.1']) {
      fs.mkdirSync(path.join(appDir, v), { recursive: true });
      fs.writeFileSync(path.join(appDir, v, 'ego-browser.exe'), '', 'utf8');
    }
    const dirs = platform.egoCliVersionDirs(appDir);
    assert.equal(dirs.length, 3, '应该列出三个版本目录');
    assert.ok(dirs[0].includes(path.join('Application', '0.7.1')), '版本最高的应排第一：' + dirs[0]);
    assert.ok(dirs[1].includes(path.join('Application', '0.6.2.10')), '第二应是 0.6.2.10：' + dirs[1]);
    assert.ok(dirs[2].includes(path.join('Application', '0.6.2.8')), '最后应是 0.6.2.8：' + dirs[2]);
    assert.ok(dirs.every((p) => path.basename(p) === 'ego-browser.exe'), '候选必须是 ego-browser.exe');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('A2 egoCliVersionDirs() 目录不存在时返回空数组，不抛错', () => {
  const dirs = platform.egoCliVersionDirs(path.join(os.tmpdir(), 'shop-accounts-not-installed-' + Date.now()));
  assert.deepEqual(dirs, []);
});

await test('A3 egoCliCandidates() 把 active_version_dir 排在版本目录之前（v0.21.31 起）', () => {
  const src = read('lib/platform/win32.mjs');
  const legacy = src.indexOf("path.join(home, '.local', 'share', 'ego', 'active_version_dir', 'ego-browser.exe')");
  const first2 = src.indexOf('egoCliVersionDirs(path.join(pf,');
  assert.ok(legacy > -1, 'active_version_dir 候选被删掉了');
  assert.ok(first2 > -1, 'egoCliCandidates 没扫版本目录（老机器还要用）');
  assert.ok(legacy < first2, 'active_version_dir 必须排最前：它才是「此刻真正在跑的版本」');
});

await test('B1 本机装了 ego lite 时，明确选 egolite 的后端就是 egolite', () => {
  const cli = ego.resolveEgoCli('');
  if (!cli) { console.log('      （本机没装 ego lite，跳过）'); return; }
  assert.equal(ego.backendFor({ browser: 'egolite' }), 'egolite', '装了 ego lite 却退回 chrome');
  assert.ok(cli.includes('ego-browser'), '解析到的 CLI 路径不像 ego-browser：' + cli);
});

await test('B2 配置里写错的 CLI 路径不会被采用（回退到自动探测或空）', () => {
  const bogus = path.join(os.tmpdir(), 'no-such-ego-browser.exe');
  const resolved = ego.resolveEgoCli(bogus);
  assert.notEqual(resolved, bogus, '不该返回配置里那个不存在的路径');
  assert.ok(resolved === null || fs.existsSync(resolved), '返回的路径必须真的存在：' + resolved);
});

await test('C1 版本号已到 0.20.29', () => {
  assert.ok(versionAtLeast(pkg.version, '0.20.29'), 'package.json 版本是 ' + pkg.version);
});

await test('C2 CHANGELOG 记录了这次修复', () => {
  assert.ok(changelog.includes('v0.20.29'), 'CHANGELOG 缺 v0.20.29');
  assert.ok(changelog.includes('active_version_dir') || changelog.includes('版本目录'), 'CHANGELOG 没讲 ego lite 版本目录');
});

await test('C3 README 的自检清单包含这一套', () => {
  assert.ok(readme.includes('features-v02029.mjs'), 'README 自检块缺 features-v02029.mjs');
});

await test('D1 egoCliChain() 给出有序候选链（配置 → 环境变量 → 探测）且只含存在的路径', () => {
  const chain = ego.egoCliChain('');
  assert.ok(Array.isArray(chain), 'egoCliChain 应返回数组');
  assert.ok(chain.length >= 1, '本机至少应有 1 个可用 CLI 候选');
  assert.ok(chain.every((p) => fs.existsSync(p)), '候选链里出现了不存在的路径：' + chain.join(' , '));
  assert.equal(new Set(chain).size, chain.length, '候选链里有重复项');
  const bogus = path.join(os.tmpdir(), 'no-such-ego-browser.exe');
  assert.ok(!ego.egoCliChain(bogus).includes(bogus), '配置里不存在的路径不该进候选链');
});

await test('D2 源码里 bootstrap 连不上会被识别成 EGO_CLI_UNREACHABLE 并换下一个 CLI', () => {
  const src = read('lib/ego.mjs');
  assert.ok(/EGO_CLI_UNREACHABLE/.test(src), '没有 EGO_CLI_UNREACHABLE 这个码');
  assert.ok(/ego_cli bootstrap/.test(src), '没有识别 bootstrap 报错文案');
  assert.ok(/async function runWithCliFallback/.test(src), '没有 runWithCliFallback（换 CLI 重试）');
  assert.ok(/cliLearned/.test(src), '没有记住跑通过的那个 CLI');
});

await test('D2b bootstrap 判定不吞页面故障，记住的 CLI 连不上会自愈', () => {
  const src = read('lib/ego.mjs');
  const fnBody = (src.match(/function isBootstrapErrorText\([\s\S]*?\n\}/) || [''])[0];
  assert.ok(fnBody, '找不到 isBootstrapErrorText()');
  assert.ok(/ego_cli bootstrap/.test(fnBody), '应认得 ego_cli bootstrap');
  assert.ok(!/Cannot connect to the browser/.test(fnBody), '不应把浏览器/CDP 故障当成 CLI 版本错配');
  assert.ok(/cli === cliLearned\) cliLearned = ''/.test(src), '记住的 CLI 连不上时应清空 cliLearned');
});

await test('D3 resolveEgoCli() 认得 EGOLITE_CLI 环境变量', () => {
  const tmp = path.join(os.tmpdir(), 'ego-cli-' + Date.now() + '.exe');
  fs.writeFileSync(tmp, '', 'utf8');
  const old = process.env.EGOLITE_CLI;
  try {
    process.env.EGOLITE_CLI = tmp;
    assert.equal(ego.resolveEgoCli(''), tmp, 'EGOLITE_CLI 没被采用');
  } finally {
    if (old === undefined) delete process.env.EGOLITE_CLI; else process.env.EGOLITE_CLI = old;
    fs.rmSync(tmp, { force: true });
  }
});

await test('D4 collect 层把 CLI 版本错配的 hint 透传出去', () => {
  const src = read('lib/collect-support.mjs');
  assert.ok(/EGO_CLI_UNREACHABLE/.test(src), 'collect-support 没处理 EGO_CLI_UNREACHABLE');
  assert.ok(/active_version_dir/.test(src), 'hint 里没给可操作的路径建议');
});

console.log('\n' + (failures.length ? '\u2717 失败 ' + failures.length + ' / 通过 ' + passed : '\u2713 全部通过（' + passed + ' 项）'));
process.exit(failures.length ? 1 : 0);
