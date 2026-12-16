const { app, BrowserWindow, screen, ipcMain, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

let win;
let isDragging = false;
let lastHover = false;
let spriteBounds = null; // {left, top, width, height} in renderer/window-local coords

function send(channel, payload) {
  if (win) win.webContents.send(channel, payload);
}

function createOverlay() {
  // For the prototype we span the primary display's work area.
  // Later: enumerate screen.getAllDisplays() and let the user pick
  // which ones Fluttershy is allowed to roam/capture.
  const display = screen.getPrimaryDisplay();
  const { x, y, width, height } = display.workArea;

  win = new BrowserWindow({
    x, y, width, height,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    hasShadow: false,
    focusable: false, // don't steal focus from whatever the friend is doing
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver'); // stays above fullscreen apps/games on most platforms
  win.setIgnoreMouseEvents(true, { forward: true }); // click-through by default
  win.loadFile(path.join(__dirname, 'index.html'));

  screen.on('display-metrics-changed', () => {
    const d = screen.getPrimaryDisplay();
    win.setBounds(d.workArea);
  });
}

// --- Hover-based interactivity for grab-and-drag -----------------------
// The window is click-through everywhere EXCEPT a small hit area right
// over the sprite, which we compute by polling the OS cursor position and
// comparing it to the sprite's last reported bounds. This is the standard
// trick for "mostly click-through, but grabbable" overlay sprites.
const HOVER_POLL_MS = 40;

function startHoverPolling() {
  setInterval(() => {
    if (isDragging || !win || !spriteBounds) return;
    const cursor = screen.getCursorScreenPoint();
    const winBounds = win.getBounds();
    const left = winBounds.x + spriteBounds.left;
    const top = winBounds.y + spriteBounds.top;
    const hovering =
      cursor.x >= left && cursor.x <= left + spriteBounds.width &&
      cursor.y >= top && cursor.y <= top + spriteBounds.height;

    if (hovering !== lastHover) {
      lastHover = hovering;
      win.setIgnoreMouseEvents(!hovering, { forward: !hovering });
    }
  }, HOVER_POLL_MS);
}

ipcMain.on('sprite-bounds', (_event, bounds) => {
  spriteBounds = bounds;
});

ipcMain.on('set-dragging', (_event, dragging) => {
  isDragging = dragging;
  if (dragging) {
    win.setIgnoreMouseEvents(false);
  }
  // when drag ends, next hover poll tick will set the correct state again
});

ipcMain.on('set-interactive', (_event, interactive) => {
  if (!win) return;
  win.setIgnoreMouseEvents(!interactive, { forward: !interactive });
});

// --- Temporary local keyboard controls ---------------------------------
// Standing in for commands that will eventually arrive over the WebSocket
// from the web console. globalShortcut only gives us discrete "pressed"
// events (no reliable key-up without a native hook library), so holding a
// direction is faked client-side with a short repeat burst that auto-stops
// — see renderer.js. Real held-key control will come for free once input
// is actually driven by mousedown/mouseup on the web console's buttons.
function registerDevControls() {
  globalShortcut.register('Left', () => send('input', { type: 'moveStart', axis: 'x', dir: -1 }));
  globalShortcut.register('Right', () => send('input', { type: 'moveStart', axis: 'x', dir: 1 }));
  globalShortcut.register('Up', () => send('input', { type: 'moveStart', axis: 'y', dir: 1 }));
  globalShortcut.register('Down', () => send('input', { type: 'moveStart', axis: 'y', dir: -1 }));
  globalShortcut.register('Space', () => send('input', { type: 'point' }));
  globalShortcut.register('F2', () => send('input', { type: 'toggleDebug' }));
}

// --- Web console connection ---------------------------------------------
// Connects to the Cloudflare Worker as the "friend" role. Incoming commands
// are forwarded into the exact same 'input' channel the keyboard dev
// controls use, so renderer.js doesn't need to know or care which source
// a command came from. Also relays state changes back out so the console
// can show a live status.
let socket = null;
let reconnectTimer = null;

function loadConfig() {
  const configPath = path.join(app.getAppPath(), 'config.json');
  if (!fs.existsSync(configPath)) {
    console.warn(
      `No config.json found at ${configPath} — running in local-only mode ` +
      '(keyboard controls still work; copy config.example.json to config.json to connect to the web console).'
    );
    return null;
  }
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const config = JSON.parse(raw);
    if (!config.workerUrl || !config.friendKey) {
      console.warn('config.json is missing workerUrl or friendKey — skipping console connection.');
      return null;
    }
    return config;
  } catch (e) {
    console.warn('config.json could not be parsed:', e.message);
    return null;
  }
}

function toWsUrl(base) {
  let url = base.trim().replace(/\/$/, '');
  url = url.replace(/^https:\/\//, 'wss://').replace(/^http:\/\//, 'ws://');
  return url;
}

function connectToWorker(config) {
  const url = `${toWsUrl(config.workerUrl)}/connect/friend?key=${encodeURIComponent(config.friendKey)}`;
  socket = new WebSocket(url);

  socket.on('open', () => {
    console.log('Connected to web console relay.');
  });

  socket.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (e) { return; }

    // Pass recognized command shapes straight through to the renderer —
    // same payload format the keyboard dev controls already use.
    if (['moveStart', 'moveStop', 'point', 'toggleDebug'].includes(msg.type)) {
      send('input', msg);
    }
    // 'peer-connected' / 'peer-disconnected' messages are owner-console-side
    // concerns and don't need any action here.
  });

  const scheduleReconnect = () => {
    socket = null;
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectToWorker(config);
    }, 3000);
  };

  socket.on('close', scheduleReconnect);
  socket.on('error', (err) => {
    console.warn('Console relay connection error:', err.message);
    scheduleReconnect();
  });
}

// Renderer reports every state change here (see preload.js reportState),
// and we forward it out to the console if we're connected.
ipcMain.on('state-changed', (_event, state) => {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: 'state', state }));
  }
});

app.whenReady().then(() => {
  createOverlay();
  registerDevControls();
  startHoverPolling();

  const config = loadConfig();
  if (config) connectToWorker(config);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});
