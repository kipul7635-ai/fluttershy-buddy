const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('chatBridge', {
  onOpen: (cb) => ipcRenderer.on('chat-open', (_e, data) => cb(data)),
  onAdd: (cb) => ipcRenderer.on('chat-add', (_e, item) => cb(item)),
  onStatus: (cb) => ipcRenderer.on('chat-status', (_e, st) => cb(st)),
  onError: (cb) => ipcRenderer.on('chat-error', (_e, msg) => cb(msg)),
  send: (text) => ipcRenderer.send('chat-send', text),
  hide: () => ipcRenderer.send('chat-hide'),
});
