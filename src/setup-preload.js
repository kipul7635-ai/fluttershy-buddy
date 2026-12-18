const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('setupBridge', {
  submitCode: (code) => ipcRenderer.invoke('submit-code', code),
});
