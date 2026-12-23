import {app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, shell, Tray} from 'electron';
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const smoke = process.argv.includes('--smoke-test');
const mac = process.platform === 'darwin';
const name = 'ShelfHub Accounts';
const root = import.meta.dirname;
const page = join(root,'extension','index.html');
const icon = join(root,'icon.png');
let win, tray, service, quitting = false, client;
app.setName(name);
if (smoke) {
  const dir = mkdtempSync(join(tmpdir(),'sh-accounts-check-'));
  process.env.DSH_SHOP_ACCOUNTS_DIR = join(dir,'accounts');
  app.setPath('userData',dir);
  app.disableHardwareAcceleration();
  setTimeout(() => fail(new Error('启动检查超时')),45000).unref();
}
function fail(e) {
  if (smoke) console.error('SMOKE_FAILED',e);
  else dialog.showErrorBox(name,'启动失败。请检查本地数据目录和端口，或先关闭旧版服务。\n' + e.message);
  app.exit(1);
}
function present() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
function trusted(event) {
  const from = event.senderFrame;
  return win && !win.isDestroyed() && from && from === win.webContents.mainFrame &&
    from.url.startsWith('file:') && fileURLToPath(from.url) === page;
}
function exportExtension() {
  const folder = join(app.getPath('userData'),'ego-extension');
  mkdirSync(folder,{recursive:true});
  for (const file of ['manifest.json','index.html','app.js','app.css','background.js']) {
    writeFileSync(join(folder,file),readFileSync(join(root,'extension',file)));
  }
  return folder;
}
function setTray() {
  const size = mac ? 18 : 24;
  const image = nativeImage.createFromPath(icon).resize({width:size,height:size});
  tray = new Tray(image);
  tray.setToolTip(name);
  const context = () => Menu.buildFromTemplate([
    {label:'店铺管理',click:present},
    {type:'separator'},
    {label:'登录系统时自动启动',type:'checkbox',enabled:app.isPackaged,
     checked:app.isPackaged && app.getLoginItemSettings().openAtLogin,
     click: item => app.setLoginItemSettings({openAtLogin:item.checked})},
    {label:'退出 ShelfHub Accounts',click:() => app.quit()}
  ]);
  if (mac) tray.setContextMenu(context());
  else {
    tray.on('click',present);
    tray.on('right-click',() => tray.popUpContextMenu(context()));
  }
}
async function start() {
  const {startService, dashboardActions} = await import('./lib/standalone/service.mjs');
  const {request} = await import('./lib/standalone/client.mjs');
  client = request;
  await app.whenReady();
  if (smoke) service = await startService({port:0,schedule:false});
  else {
    const existing = await request('list').catch(() => null);
    if (!existing?.accounts) {
      try { service = await startService(); }
      catch(e) {
        if (e.code !== 'EADDRINUSE') throw e;
        service = await startService({port:0});
      }
    }
  }
  if (mac) Menu.setApplicationMenu(Menu.buildFromTemplate([
    {label:name,submenu:[{role:'about'},{role:'hide'},{role:'quit'}]},
    {role:'editMenu'},{role:'windowMenu'}]));
  else Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    title:name,width:1180,height:750,minWidth:760,minHeight:520,show:false,
    backgroundColor:'#f5f7f6',icon,
    webPreferences:{preload:join(root,'preload.cjs'),sandbox:true,nodeIntegration:false,contextIsolation:true}
  });
  win.webContents.setWindowOpenHandler(() => ({action:'deny'}));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_webContents,_permission,answer) => answer(false));
  win.on('close',event => { if (!quitting) {event.preventDefault();win.hide();} });
  let loaded = false;
  ipcMain.handle('accounts:call',async (event,action,args) => {
    if (!trusted(event)) throw Error('请求来源无效');
    if (action === 'desktop-info') return {version:app.getVersion(),local:!!service};
    if (action === 'extension-folder' && !smoke) {
      const folder = exportExtension();
      const error = await shell.openPath(folder);
      if (error) throw Error('无法打开扩展目录');
      return {folder};
    }
    if (!dashboardActions.has(action) && action !== 'pair' && action !== 'revoke') throw Error('不支持该操作');
    if (smoke && !['list','history'].includes(action)) throw Error('自检只允许读取测试数据');
    const result = await client(action,args);
    if (action === 'list' && result.accounts && result.platforms?.length) loaded = true;
    return result;
  });
  ipcMain.once('accounts:ready', async event => {
    if (!smoke || !trusted(event) || !loaded) return;
    try {
      const canRender = await win.webContents.executeJavaScript(
        'document.querySelector("#dashboard").hidden === false && !!document.querySelector("#rows .empty")');
      if (!canRender) throw Error('未显示空店铺列表');
      const {code} = await client('pair');
      if (!code?.startsWith(service.port + '.')) throw Error('服务未能生成配对码');
      await service.close();
      console.log('SMOKE_OK',process.platform,process.arch,app.getVersion());
      app.exit(0);
    } catch (e) {fail(e);}
  });
  if (!smoke) {
    setTray();
    win.once('ready-to-show',present);
  } else {
    win.webContents.on('console-message', details => {
      if (details.level === 'error') console.error(details.message);
    });
  }
  await win.loadFile(page);
}
if (!smoke && !app.requestSingleInstanceLock()) app.exit(0);
else {
  app.on('second-instance',present);
  app.on('activate',present);
  app.on('before-quit',event => {
    if (quitting) return;
    quitting = true;
    tray?.destroy();
    if (service) {
      event.preventDefault();
      service.close().finally(() => app.quit());
    }
  });
  start().catch(fail);
}
