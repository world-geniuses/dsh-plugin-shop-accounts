import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const here = import.meta.dirname;
const root = resolve(here, '..');
const stage = join(here, 'app');
const {version} = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));
rmSync(stage, {recursive:true, force:true});
mkdirSync(stage, {recursive:true});
const pack = {
  name: 'shelfhub-accounts',
  productName: 'ShelfHub Accounts',
  version, main:'main.mjs', type:'module',
  description:'Ego Lite 多平台账号与登录环境管理',
  author:'world-geniuses', license:'MIT'
};
writeFileSync(join(stage, 'package.json'), JSON.stringify(pack, null, 2));
for (const file of ['main.mjs','preload.cjs','icon.png']) cpSync(join(here,file),join(stage,file));
for (const file of ['manifest.json','app.js','app.css','background.js','index.html'])
  cpSync(join(root,'extension',file),join(stage,'extension',file));
// Never package the checkout or a user's app data. This list is the runtime import graph.
for (const mod of ['store','coordination','standalone/browser','standalone/browser-discovery','standalone/sites',
  'platforms','login-modes','platform/index','platform/win32','platform/darwin','platform/unsupported',
  'standalone/service','standalone/core','standalone/client','standalone/ego-driver']) {
  const file = 'lib/' + mod + '.mjs';
  cpSync(join(root,file), join(stage,file));
}
cpSync(join(root,'LICENSE'),join(stage,'LICENSE'));
console.log('ShelfHub Accounts ' + version + ' · standalone desktop');
