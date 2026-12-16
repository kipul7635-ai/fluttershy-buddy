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
  reportState: (state) => {
    ipcRenderer.send('state-changed', state);
  },
});
