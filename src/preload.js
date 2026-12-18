const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('buddyBridge', {
  onInput: (callback) => {
    ipcRenderer.on('input', (_event, payload) => callback(payload));
  },
  // Debug mode needs to actually click buttons, so this temporarily turns
  // off the window's normal click-through behavior.
  setInteractive: (interactive) => {
    ipcRenderer.send('set-interactive', interactive);
  },
  // Tells main.js where the sprite currently is on screen, so it can tell
  // when the real OS cursor is hovering over her (for grab-and-drag).
  reportBounds: (bounds) => {
    ipcRenderer.send('sprite-bounds', bounds);
  },
  // Keeps the window interactive for the whole drag, even if the cursor
  // briefly gets ahead of the sprite's last reported position.
  setDragging: (dragging) => {
    ipcRenderer.send('set-dragging', dragging);
  },
  // Lets the web console show a live "what is she doing right now" status.
  reportState: (state, flying) => {
    ipcRenderer.send('state-changed', state, !!flying);
  },
  // WebRTC signaling + screen-share lifecycle (used by stream.js).
  // 'signal' carries watch-start / rtc / watch-stop / watch-quality /
  // share-paused from the owner (via main.js); sendSignal sends rtc
  // offers/ICE back out; reportLive tells main (and the owner) whether a
  // stream is actually running.
  onSignal: (callback) => {
    ipcRenderer.on('signal', (_event, payload) => callback(payload));
  },
  sendSignal: (payload) => {
    ipcRenderer.send('signal-out', payload);
  },
  reportLive: (info) => {
    ipcRenderer.send('live-state', info);
  },
});
