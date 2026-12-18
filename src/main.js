const { app, BrowserWindow, screen, ipcMain, globalShortcut, desktopCapturer, session } = require('electron');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');
const { InteractionController } = require('./interact');
const { createBackend, checkSupport } = require('./input/backends');

let win;
let isDragging = false;
let lastHover = false;
let spriteBounds = null; // {left, top, width, height} in renderer/window-local coords

// --- Sharing state ---------------------------------------------------------
let config = null;
let ownerOnline = false;      // is the owner's console connected right now?
let liveActive = false;       // is a live WebRTC stream running right now?
let sharingPaused = false;    // friend-side kill switch (F9) — blocks live AND ambient
let interaction = null;       // remote clicking/typing/mouse control; OFF until the friend presses F8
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

// --- Local keyboard shortcuts -------------------------------------------
// She is controlled from the web console only; there are no movement keys on
// the PC anymore. These are the only global shortcuts left:
//   F2  debug panel (sprite scale/offset tuning)
//   F8  allow/stop remote interaction (clicks, typing, mouse control) — off at every launch
//   F9  pause/resume all screen sharing (friend-side privacy switch)
//   F10 change the friend code
function registerDevControls() {
  globalShortcut.register('F2', () => send('input', { type: 'toggleDebug' }));
  // Friend-side privacy switch: instantly stops any live stream and holds
  // back ambient snapshots until pressed again. Will move to the tray menu.
  globalShortcut.register('F8', () => { if (interaction) interaction.toggleAllowed(); });
  globalShortcut.register('F9', toggleSharingPaused);
  globalShortcut.register('F10', () => openSetupWindow()); // change friend code
}

function toggleSharingPaused() {
  sharingPaused = !sharingPaused;
  if (sharingPaused) {
    send('signal', { type: 'watch-stop' });
    if (interaction) interaction.stopAll('paused'); // let go of any held buttons / mouse mode
  }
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

// Where the setup window saves the friend code (per user, survives updates).
function friendConfigPath() {
  return path.join(app.getPath('userData'), 'friend.json');
}

// A friend code looks like "FB1." + base64url("<worker url>\n<friend key>").
// The console's "Add friend" button makes them; one paste is all a friend needs.
function parseFriendCode(raw) {
  if (typeof raw !== 'string') return null;
  const code = raw.replace(/\s+/g, '');
  if (!code.startsWith('FB1.')) return null;
  let decoded;
  try { decoded = Buffer.from(code.slice(4), 'base64url').toString('utf8'); } catch (e) { return null; }
  const [workerUrl, friendKey] = decoded.split('\n');
  if (!/^https?:\/\/\S+$/.test(workerUrl || '')) return null;
  if (!/^[A-Za-z0-9_-]{16,200}$/.test(friendKey || '')) return null;
  return { workerUrl, friendKey };
}

function loadConfig() {
  // 1. The friend code saved by the setup window.
  try {
    const saved = friendConfigPath();
    if (fs.existsSync(saved)) {
      const parsed = JSON.parse(fs.readFileSync(saved, 'utf8'));
      if (parsed.workerUrl && parsed.friendKey) return parsed;
    }
  } catch (e) {
    console.warn('Saved friend code could not be read:', e.message);
  }

  // 2. Dev fallback: a config.json next to package.json.
  const configPath = path.join(app.getAppPath(), 'config.json');
  if (fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed.workerUrl && parsed.friendKey) return parsed;
      console.warn('config.json is missing workerUrl or friendKey — ignoring it.');
    } catch (e) {
      console.warn('config.json could not be parsed:', e.message);
    }
  }
  return null; // no code yet -> the setup window opens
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
  if (lastState) sendToOwner({ type: 'state', ...lastState });
  if (interaction) sendToOwner({ type: 'interaction', ...interaction.status() });
  sendAmbientSnapshot();
}

function onOwnerGone() {
  ownerOnline = false;
  send('signal', { type: 'watch-stop' }); // never leave capture running for nobody
  if (interaction) interaction.stopAll('owner-left'); // ...or a mouse button held for nobody
}

// Bumped whenever a connection is (re)started or stopped, so callbacks from
// an old socket can tell they're stale and do nothing.
let connectEpoch = 0;
let rejected = false; // the relay told us our code is invalid/removed: stop retrying

function stopWorkerConnection() {
  connectEpoch++;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (socket) { try { socket.close(); } catch (e) {} socket = null; }
  ownerOnline = false;
  send('signal', { type: 'watch-stop' });
  if (interaction) interaction.stopAll('disconnected');
}

function handleRejected(kind) {
  if (rejected) return;
  rejected = true;
  stopWorkerConnection();
  openSetupWindow(
    kind === 'removed'
      ? 'You were removed from the world. Ask for a new friend code if that wasn’t intended.'
      : 'That friend code was rejected. Ask for a new one.'
  );
}

function connectToWorker() {
  const epoch = ++connectEpoch;
  rejected = false;
  const live = () => epoch === connectEpoch;
  const url = `${toWsUrl(config.workerUrl)}/connect/friend?key=${encodeURIComponent(config.friendKey)}`;

  const scheduleReconnect = () => {
    if (!live()) return;
    socket = null;
    ownerOnline = false;
    send('signal', { type: 'watch-stop' }); // relay gone -> nobody can see the stream anyway
    if (interaction) interaction.stopAll('disconnected');
    if (rejected || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (epoch === connectEpoch) connectToWorker();
    }, 3000);
  };

  try {
    socket = new WebSocket(url);
  } catch (e) {
    // A malformed workerUrl throws synchronously here rather than emitting
    // a normal 'error' event — without this catch it crashes the whole app.
    console.warn('Could not connect to console relay (check the friend code / workerUrl):', e.message);
    scheduleReconnect();
    return;
  }

  socket.on('open', () => {
    if (live()) console.log('Connected to web console relay.');
  });

  socket.on('message', async (data) => {
    if (!live()) return;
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
      case 'move':      // {x, y} vector, streamed while a control is held
      case 'flight':    // {on}
      case 'rest':      // sit -> lay -> sleep
      case 'toggleDebug':
        send('input', msg);
        break;

      // Remote interaction. The controller ignores all of these unless the
      // friend has switched interaction on with F8 (and sharing isn't paused).
      case 'click':
      case 'hold':
      case 'interact-ping':
      case 'mouse-mode':
      case 'cursor':
      case 'type':
      case 'key':
        if (interaction) interaction.handle(msg);
        break;

      // Text for the bubble above her. Only plain strings get through.
      case 'say':
        if (typeof msg.text === 'string') send('input', { type: 'say', text: msg.text.slice(0, 300) });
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

  socket.on('close', (code) => {
    if (live() && code === 4001) handleRejected('removed'); // owner removed this friend
    scheduleReconnect();
  });
  socket.on('error', (err) => {
    if (!live()) return;
    console.warn('Console relay connection error:', err.message);
    if (/\b401\b/.test(err.message)) handleRejected('invalid'); // key not recognised
    scheduleReconnect();
  });
}

// --- Friend-code setup window ---------------------------------------------
// A small normal window where the friend pastes the code once. Opens
// automatically when there's no saved code (or the code gets rejected), and
// any time with F10 to switch to a different code.
let setupWin = null;

function openSetupWindow(note = '') {
  if (setupWin && !setupWin.isDestroyed()) { setupWin.focus(); return; }
  setupWin = new BrowserWindow({
    width: 480,
    height: 340,
    resizable: false,
    autoHideMenuBar: true,
    alwaysOnTop: true, // the overlay sits at a very high level; stay reachable
    title: 'Fluttershy Buddy: friend code',
    webPreferences: {
      preload: path.join(__dirname, 'setup-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  setupWin.setMenu(null);
  setupWin.loadFile(path.join(__dirname, 'setup.html'), { query: { note } });
  setupWin.on('closed', () => { setupWin = null; });
}

ipcMain.handle('submit-code', async (_event, raw) => {
  const parsed = parseFriendCode(raw);
  if (!parsed) return { ok: false, error: 'That doesn’t look like a friend code. Paste the whole thing, starting with FB1.' };

  // Make sure the server actually accepts it before saving anything.
  try {
    const res = await fetch(
      `${toHttpUrl(parsed.workerUrl)}/ice?key=${encodeURIComponent(parsed.friendKey)}`,
      { signal: AbortSignal.timeout(6000) }
    );
    if (res.status === 401) return { ok: false, error: 'That code isn’t valid. It may have been removed, so ask for a new one.' };
    if (!res.ok) return { ok: false, error: `The server answered with an error (${res.status}).` };
  } catch (e) {
    return { ok: false, error: 'Couldn’t reach the server. Check your internet and try again.' };
  }

  try {
    fs.mkdirSync(path.dirname(friendConfigPath()), { recursive: true });
    fs.writeFileSync(friendConfigPath(), JSON.stringify(parsed, null, 2));
  } catch (e) {
    return { ok: false, error: 'Couldn’t save the code: ' + e.message };
  }

  config = parsed;
  stopWorkerConnection();
  connectToWorker();
  setTimeout(() => { if (setupWin && !setupWin.isDestroyed()) setupWin.close(); }, 1500);
  return { ok: true };
});

// Renderer reports every state change here (see preload.js reportState),
// and we forward it out to the console if we're connected.
let lastState = null; // { state, flying } — resent whenever the owner (re)connects
ipcMain.on('state-changed', (_event, state, flying) => {
  lastState = { state, flying: !!flying };
  sendToOwner({ type: 'state', ...lastState });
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

// The spot just in front of her in screen (DIP) coordinates, as reported by
// the overlay (renderer.js, frontPoint).
function frontScreenPoint() {
  if (!win || !spriteBounds || !spriteBounds.front) return null;
  const b = win.getBounds();
  return { x: b.x + spriteBounds.front.x, y: b.y + spriteBounds.front.y };
}

function createInteraction() {
  interaction = new InteractionController({
    createBackend: () => createBackend(),
    checkSupport: () => checkSupport(),
    screen: {
      getCursor: () => screen.getCursorScreenPoint(),
      // Electron works in DIPs; the input helpers want real pixels.
      toPhysical: (p) => {
        if (process.platform === 'win32') return screen.dipToScreenPoint(p);
        const f = screen.getPrimaryDisplay().scaleFactor || 1;
        return { x: p.x * f, y: p.y * f };
      },
      getBounds: () => screen.getPrimaryDisplay().bounds,
    },
    getFront: frontScreenPoint,
    flashPoint: (ms) => send('input', { type: 'point', ms }),
    notify: (status) => {
      sendToOwner({ type: 'interaction', ...status });
      send('input', { type: 'interaction-state', ...status }); // the friend's on-screen badge
    },
    isPaused: () => sharingPaused,
  });
  interaction.init();
  setInterval(() => interaction.tick(), 16);
}

app.whenReady().then(() => {
  createOverlay();
  installDisplayMediaHandler();
  createInteraction();
  registerDevControls();
  startHoverPolling();
  scheduleAmbient();

  config = loadConfig();
  if (config) connectToWorker();
  else openSetupWindow(); // first run: ask for the friend code
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  if (interaction) interaction.shutdown(); // release any held button, stop the helper
  globalShortcut.unregisterAll();
});
