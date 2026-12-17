const { app, BrowserWindow, screen, ipcMain, globalShortcut, desktopCapturer, session } = require('electron');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

let win;
let isDragging = false;
let lastHover = false;
let spriteBounds = null; // {left, top, width, height} in renderer/window-local coords

// --- Sharing state ---------------------------------------------------------
let config = null;
let ownerOnline = false;      // is the owner's console connected right now?
let liveActive = false;       // is a live WebRTC stream running right now?
let sharingPaused = false;    // friend-side kill switch (F9) — blocks live AND ambient
let ambientIntervalMs = 30 * 1000; // owner can change this (10s–10min), see 'ambient-config'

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
    backgroundColor: '#00000000', // explicit transparent ARGB — some GPU/driver setups
                                   // render transparent:true alone as an opaque block without this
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
      // The overlay doubles as the WebRTC sender (see stream.js), so keep its
      // timers/encoder running at full speed even if the OS thinks it's idle.
      backgroundThrottling: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver'); // stays above fullscreen apps/games on most platforms
  win.setIgnoreMouseEvents(true, { forward: true }); // click-through by default
  win.loadFile(path.join(__dirname, 'index.html'));

  // TEMPORARY diagnostics — forwards any error from the overlay page (JS
  // errors, console.log/error calls) straight into this terminal, so we
  // don't need a separate DevTools window to see what's going wrong.
  // Safe to remove once the blank/opaque window issue is confirmed fixed.
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    console.error('Overlay page failed to load:', errorCode, errorDescription);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    console.error('Overlay renderer crashed:', details.reason);
  });
  win.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    console.log(`[overlay console] ${message} (${sourceId}:${line})`);
  });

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
  // Friend-side privacy switch: instantly stops any live stream and holds
  // back ambient snapshots until pressed again. Will move to the tray menu.
  globalShortcut.register('F9', toggleSharingPaused);
}

function toggleSharingPaused() {
  sharingPaused = !sharingPaused;
  if (sharingPaused) send('signal', { type: 'watch-stop' });
  send('signal', { type: 'share-paused', paused: sharingPaused });
  sendToOwner({ type: 'privacy', paused: sharingPaused });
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
    const parsed = JSON.parse(raw);
    if (!parsed.workerUrl || !parsed.friendKey) {
      console.warn('config.json is missing workerUrl or friendKey — skipping console connection.');
      return null;
    }
    return parsed;
  } catch (e) {
    console.warn('config.json could not be parsed:', e.message);
    return null;
  }
}

function toWsUrl(base) {
  let url = base.trim().replace(/\/$/, '');
  url = url.replace(/^https:\/\//, 'wss://').replace(/^http:\/\//, 'ws://');
  if (!/^wss?:\/\//.test(url)) url = 'wss://' + url; // tolerate a bare domain with no protocol
  return url;
}

function toHttpUrl(base) {
  let url = base.trim().replace(/\/$/, '');
  url = url.replace(/^wss:\/\//, 'https://').replace(/^ws:\/\//, 'http://');
  if (!/^https?:\/\//.test(url)) url = 'https://' + url;
  return url;
}

function sendToOwner(payload) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

// --- WebRTC support ------------------------------------------------------
// The actual peer connection lives in the overlay renderer (src/stream.js)
// because that's where Chromium's WebRTC stack is. This file's job is just:
//  1. let the renderer capture the primary screen without a picker dialog,
//  2. ferry signaling messages between the relay socket and the renderer,
//  3. fetch ICE (STUN/TURN) servers from the Worker's /ice endpoint.
const FALLBACK_ICE = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];

async function fetchIceServers() {
  if (!config) return FALLBACK_ICE;
  try {
    const res = await fetch(
      `${toHttpUrl(config.workerUrl)}/ice?key=${encodeURIComponent(config.friendKey)}`,
      { signal: AbortSignal.timeout(4000) }
    );
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (Array.isArray(data.iceServers) && data.iceServers.length) return data.iceServers;
  } catch (e) {
    console.warn('Could not fetch ICE servers, falling back to STUN only:', e.message);
  }
  return FALLBACK_ICE;
}

function installDisplayMediaHandler() {
  // Answers the renderer's getDisplayMedia() call automatically with the
  // primary display, so there's no "choose what to share" dialog on the
  // friend's PC. Denied outright while sharing is paused.
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    if (sharingPaused) { callback({}); return; }
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'] });
      const primaryId = String(screen.getPrimaryDisplay().id);
      const source = sources.find((s) => s.display_id === primaryId) || sources[0];
      callback(source ? { video: source } : {});
    } catch (e) {
      console.warn('Screen source lookup failed:', e.message);
      callback({});
    }
  }, { useSystemPicker: false });
}

// Renderer -> owner: only WebRTC signaling is allowed through this channel.
ipcMain.on('signal-out', (_event, msg) => {
  if (msg && msg.type === 'rtc') sendToOwner(msg);
});

// Renderer reports when a live stream actually starts/stops.
ipcMain.on('live-state', (_event, info) => {
  const wasLive = liveActive;
  liveActive = !!(info && info.live);
  sendToOwner({ type: 'watch-status', ...info });
  // The moment a live view ends, push one fresh ambient snapshot so the
  // owner's "last seen" picture of this friend isn't stale.
  if (wasLive && !liveActive) setTimeout(() => sendAmbientSnapshot(), 500);
});

function onOwnerPresent() {
  ownerOnline = true;
  sendToOwner({ type: 'privacy', paused: sharingPaused });
  sendAmbientSnapshot();
}

function onOwnerGone() {
  ownerOnline = false;
  send('signal', { type: 'watch-stop' }); // never leave capture running for nobody
}

function connectToWorker() {
  const url = `${toWsUrl(config.workerUrl)}/connect/friend?key=${encodeURIComponent(config.friendKey)}`;

  try {
    socket = new WebSocket(url);
  } catch (e) {
    // A malformed workerUrl throws synchronously here rather than emitting
    // a normal 'error' event — without this catch it crashes the whole app.
    console.warn('Could not connect to console relay (check workerUrl in config.json):', e.message);
    socket = null;
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => { reconnectTimer = null; connectToWorker(); }, 3000);
    }
    return;
  }

  socket.on('open', () => {
    console.log('Connected to web console relay.');
  });

  socket.on('message', async (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (e) { return; }

    // Presence messages come from the relay itself.
    if (msg.type === 'peer-connected') { if (msg.role === 'owner') onOwnerPresent(); return; }
    if (msg.type === 'peer-disconnected') { if (msg.role === 'owner') onOwnerGone(); return; }

    // Anything else was sent by the owner, so they're clearly here.
    ownerOnline = true;

    switch (msg.type) {
      // Pass recognized command shapes straight through to the renderer —
      // same payload format the keyboard dev controls already use.
      case 'moveStart':
      case 'moveStop':
      case 'point':
      case 'toggleDebug':
        send('input', msg);
        break;

      // Owner wants to watch this friend's screen live.
      case 'watch-start': {
        if (sharingPaused) {
          sendToOwner({ type: 'watch-status', sid: msg.sid, live: false, reason: 'paused' });
          break;
        }
        const iceServers = await fetchIceServers();
        send('signal', { ...msg, iceServers });
        break;
      }

      case 'rtc':
      case 'watch-stop':
      case 'watch-quality':
        send('signal', msg);
        break;

      // Owner tunes how often ambient snapshots arrive (while NOT watching live).
      case 'ambient-config': {
        const ms = Number(msg.intervalMs);
        if (Number.isFinite(ms)) {
          ambientIntervalMs = Math.min(10 * 60 * 1000, Math.max(10 * 1000, ms));
          scheduleAmbient();
        }
        break;
      }
    }
  });

  const scheduleReconnect = () => {
    socket = null;
    ownerOnline = false;
    send('signal', { type: 'watch-stop' }); // relay gone -> nobody can see the stream anyway
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectToWorker();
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
  sendToOwner({ type: 'state', state });
});

// --- Ambient screen snapshots --------------------------------------------
// Low-frequency, low-fidelity screenshots over the same WebSocket — the
// "what are they up to" view for friends the owner is NOT currently
// watching live. They only run while the owner's console is connected,
// pause while a live stream is active (the live view replaces them), and
// stop completely while the friend has sharing paused (F9).
const SNAPSHOT_WIDTH = 960; // downscaled — keeps payloads small over the relay
const SNAPSHOT_JPEG_QUALITY = 60; // 0-100

async function captureSnapshot() {
  try {
    const display = screen.getPrimaryDisplay();
    const aspect = display.size.height / display.size.width;
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: SNAPSHOT_WIDTH, height: Math.round(SNAPSHOT_WIDTH * aspect) },
    });
    if (!sources.length) return null;
    const primaryId = String(display.id);
    const source = sources.find((s) => s.display_id === primaryId) || sources[0];
    const jpeg = source.thumbnail.toJPEG(SNAPSHOT_JPEG_QUALITY);
    return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
  } catch (e) {
    console.warn('Snapshot capture failed:', e.message);
    return null;
  }
}

async function sendAmbientSnapshot() {
  if (!ownerOnline || sharingPaused || liveActive) return;
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  const dataUrl = await captureSnapshot();
  if (dataUrl && !sharingPaused && !liveActive) {
    sendToOwner({ type: 'snapshot', data: dataUrl, t: Date.now() });
  }
}

let ambientTimer = null;
function scheduleAmbient() {
  clearTimeout(ambientTimer);
  ambientTimer = setTimeout(async () => {
    await sendAmbientSnapshot();
    scheduleAmbient();
  }, ambientIntervalMs);
}

app.whenReady().then(() => {
  createOverlay();
  installDisplayMediaHandler();
  registerDevControls();
  startHoverPolling();
  scheduleAmbient();

  config = loadConfig();
  if (config) connectToWorker();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});
