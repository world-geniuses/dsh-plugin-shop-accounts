const {contextBridge, ipcRenderer} = require('electron');
contextBridge.exposeInMainWorld('shelfhubDesktop', {
  call: (action,args = {}) => ipcRenderer.invoke('accounts:call',action,args),
  ready: () => ipcRenderer.send('accounts:ready')
});
