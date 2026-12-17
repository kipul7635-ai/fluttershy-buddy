// --- Config ---------------------------------------------------------
const WALK_SPEED = 3; // px per tick
const FLY_SPEED = 4;
const FALL_SPEED = 6; // uncontrolled descent speed, constant (no acceleration for now)
const TICK_MS = 1000 / 30;

// Real idle-decay timing is 10 minutes per step, per spec. Overridable
// here for testing without waiting around.
const IDLE_STEP_MS = 10 * 60 * 1000;
// const IDLE_STEP_MS = 5000; // <-- uncomment for fast local testing

const MOUSEOVER_MIN_MS = 15 * 1000;
const MOUSEOVER_MAX_MS = 60 * 1000;

const SPRITES = {
  idle: 'assets/idle.gif',
  mouseover: 'assets/mouseover.gif',
  walk: 'assets/trot.gif',
  fly_idle: 'assets/fly_idle.gif',
  fly: 'assets/fly.gif',
  sit: 'assets/sit.gif',
  lay: 'assets/lay.gif',
  sleep: 'assets/sleep.gif',
  point: 'assets/point.gif',
  drag: 'assets/drag.gif',
  fall: 'assets/fall.gif',
};

// Which direction the source gifs themselves face by default. If she's
// backwards while walking, flip this one value instead of touching the
// flip logic below.
const NATIVE_FACING = 'left'; // 'left' or 'right'

const GROUND_LADDER = ['idle', 'sit', 'lay', 'sleep'];

// --- Per-state scale/offset overrides ---------------------------------
// Each gif can have very different canvas padding around the actual pony,
// which makes some states look bigger/smaller or sit at a different height
// than others even though the code treats them identically. These are the
// values measured by hand; they're the real defaults now, not scale 1/0/0.
// The debug panel (F2) still lets you nudge from here and persists changes
// in localStorage, which take priority over these when present.
const DEFAULT_SPRITE_CONFIG = { scale: 1, offsetX: 0, offsetY: 0 };
const BUILTIN_SPRITE_CONFIG = {
  sleep: { scale: 1, offsetX: 0, offsetY: -25 },
  sit: { scale: 2, offsetX: 20, offsetY: -5 },
  lay: { scale: 2, offsetX: 20, offsetY: -20 },
  point: { scale: 2, offsetX: 25, offsetY: 0 },
  fall: { scale: 2, offsetX: 25, offsetY: 0 },
};
const CONFIG_STORAGE_KEY = 'fluttershy_sprite_config';

function loadSpriteConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch (e) {
    return {};
  }
}

function saveSpriteConfig(config) {
  localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(config));
}

// States where arrow/button input is ignored entirely: she's not in
// control of herself (falling uncontrollably or being carried).
const UNCONTROLLED_STATES = ['fall', 'drag'];

// --- State machine ----------------------------------------------------
// NOTE: window-edge platforms (standing on top of other apps' windows)
// were prototyped and then deliberately dropped — the native OS-window
// library needed for it required a heavy Visual Studio Build Tools
// install with no guarantee of success. This version is floor-only:
// flying down or falling always lands on the real screen bottom (y = 0).
class FluttershyFSM {
  constructor(imgEl, stageEl, onStateChange) {
    this.img = imgEl;
    this.stage = stageEl;
    this.state = 'idle';
    this.facing = 1; // 1 = right, -1 = left
    this.x = 40;
    this.y = 0; // height above the floor (0 = standing on the screen bottom)
    this.onStateChange = onStateChange || (() => {});

    this.spriteConfig = loadSpriteConfig(); // user overrides, take priority over BUILTIN_SPRITE_CONFIG

    this._idleTimer = null;
    this._mouseoverTimer = null;
    this._fallLoop = null;

    this._render();
    this._armIdleDecay();
    this._armMouseover();
  }

  // ---- debug helpers ----
  getConfig(state = this.state) {
    return {
      ...DEFAULT_SPRITE_CONFIG,
      ...(BUILTIN_SPRITE_CONFIG[state] || {}),
      ...(this.spriteConfig[state] || {}),
    };
  }

  adjustConfig(state, delta) {
    const current = this.getConfig(state);
    const next = {
      scale: Math.max(0.1, +(current.scale + (delta.scale || 0)).toFixed(2)),
      offsetX: current.offsetX + (delta.offsetX || 0),
      offsetY: current.offsetY + (delta.offsetY || 0),
    };
    this.spriteConfig[state] = next;
    saveSpriteConfig(this.spriteConfig);
    this._render();
    return next;
  }

  resetConfig(state) {
    delete this.spriteConfig[state];
    saveSpriteConfig(this.spriteConfig);
    this._render();
    return this.getConfig(state);
  }

  // ---- public input handlers ----
  get isFlying() {
    return this.state === 'fly' || this.state === 'fly_idle';
  }

  get isControllable() {
    return !UNCONTROLLED_STATES.includes(this.state);
  }

  moveHorizontal(dir) {
    if (!this.isControllable) return;
    this._clearIdleDecay();
    this._clearMouseover();

    // Standing up from any resting pose before walking, per spec.
    if (GROUND_LADDER.includes(this.state) && this.state !== 'idle') {
      this.state = 'idle';
    }

    this.facing = dir;
    if (this.isFlying) {
      this.state = 'fly';
      this.x += dir * FLY_SPEED;
    } else {
      this.state = 'walk';
      this.x += dir * WALK_SPEED;
    }
    this._clampToStage();
    this._render();
  }

  // Only meaningful while flying — grounded Up/Down go through
  // upperButton()/lowerButton() instead (see below).
  moveVertical(dir) {
    if (!this.isControllable || !this.isFlying) return;
    this._clearIdleDecay();
    this._clearMouseover();

    this.state = 'fly';
    this.y += dir * FLY_SPEED;
    this._clampToStage();

    if (this.y <= 0) {
      // Touched the screen floor while flying down: automatic landing.
      this.y = 0;
      this.state = 'idle';
    }
    this._render();
  }

  stopMoving() {
    if (!this.isControllable) return;
    if (this.state === 'walk') this.state = 'idle';
    if (this.state === 'fly') this.state = 'fly_idle';
    this._render();
    this._armIdleDecay();
    this._armMouseover();
  }

  // Up key: stands up from sit/lay/sleep, or takes off from idle/walk.
  // While already flying this does nothing — once airborne, Up/Down are
  // vertical thrust via moveVertical() instead of a step button.
  upperButton() {
    if (!this.isControllable) return;
    this._clearIdleDecay();
    this._clearMouseover();

    if (this.state === 'sit' || this.state === 'lay' || this.state === 'sleep') {
      this.state = 'idle';
    } else if (this.state === 'idle' || this.state === 'walk') {
      this.state = 'fly_idle';
    }

    this._render();
    this._armIdleDecay();
    this._armMouseover();
  }

  // Down key: steps down the ground ladder (idle -> sit -> lay -> sleep).
  // Landing while flying is automatic (touching the floor), not a button
  // press, so this does nothing while airborne.
  lowerButton() {
    if (!this.isControllable) return;
    if (this.isFlying) return;
    this._clearIdleDecay();
    this._clearMouseover();

    const i = GROUND_LADDER.indexOf(this.state);
    if (i >= 0 && i < GROUND_LADDER.length - 1) {
      this.state = GROUND_LADDER[i + 1];
    }
    this._render();
    this._armIdleDecay();
    this._armMouseover();
  }

  point() {
    // Only allowed standing on the ground, not flying, not sitting/laying/sleeping.
    if (this.state !== 'idle') return;
    this._clearMouseover();
    const prev = this.state;
    this.state = 'point';
    this._render();
    setTimeout(() => {
      if (this.state === 'point') {
        this.state = prev;
        this._render();
        this._armIdleDecay();
        this._armMouseover();
      }
    }, 900); // tweak to actual point.gif duration
  }

  // Grabbed by a friend's cursor.
  startDrag() {
    this._clearMouseover();
    this._clearIdleDecay();
    this._stopFalling();
    this.state = 'drag';
    this._render();
  }

  // Dragged position updates while held (called continuously on mousemove).
  dragTo(x, y) {
    if (this.state !== 'drag') return;
    this.x = x;
    this.y = Math.max(0, y);
    this._clampToStage();
    this._render();
  }

  // Released. If she was let go above the floor, she falls uncontrollably;
  // if already at floor level, she just lands standing.
  endDrag() {
    if (this.y > 0) {
      this.state = 'fall';
      this._render();
      this._startFalling();
    } else {
      this.y = 0;
      this.state = 'idle';
      this._render();
      this._armIdleDecay();
      this._armMouseover();
    }
  }

  // ---- internals ----
  _startFalling() {
    this._stopFalling();
    this._fallLoop = setInterval(() => {
      this.y -= FALL_SPEED;
      if (this.y <= 0) {
        this.y = 0;
        this.state = 'idle';
        this._stopFalling();
        this._armIdleDecay();
        this._armMouseover();
      }
      this._render();
    }, TICK_MS);
  }

  _stopFalling() {
    if (this._fallLoop) clearInterval(this._fallLoop);
    this._fallLoop = null;
  }

  _clampToStage() {
    const maxX = this.stage.clientWidth - this.img.clientWidth;
    if (this.x < 0) this.x = 0;
    if (this.x > maxX) this.x = maxX;

    const maxY = this.stage.clientHeight - this.img.clientHeight;
    if (this.y < 0) this.y = 0;
    if (this.y > maxY) this.y = maxY;
  }

  _render() {
    const src = SPRITES[this.state];
    const stateChanged = this.img.getAttribute('data-state') !== this.state;
    if (stateChanged) {
      this.img.src = src;
      this.img.setAttribute('data-state', this.state);
    }
    this.img.style.left = `${this.x}px`;
    this.img.style.bottom = `${this.y}px`;

    const nativeSign = NATIVE_FACING === 'right' ? 1 : -1;
    const flipX = this.facing * nativeSign;

    const { scale, offsetX, offsetY } = this.getConfig(this.state);
    this.img.style.transform =
      `translate(${offsetX}px, ${-offsetY}px) scale(${flipX * scale}, ${scale})`;

    if (stateChanged) this.onStateChange(this.state);
  }

  _armIdleDecay() {
    this._clearIdleDecay();
    if (this.state !== 'idle') return;
    this._idleTimer = setTimeout(() => {
      if (this.state === 'idle') {
        this.lowerButton(); // idle -> sit -> lay -> sleep, re-armed each hop
      }
    }, IDLE_STEP_MS);
  }

  _clearIdleDecay() {
    if (this._idleTimer) clearTimeout(this._idleTimer);
    this._idleTimer = null;
  }

  _armMouseover() {
    this._clearMouseover();
    if (this.state !== 'idle') return;
    const delay = MOUSEOVER_MIN_MS + Math.random() * (MOUSEOVER_MAX_MS - MOUSEOVER_MIN_MS);
    this._mouseoverTimer = setTimeout(() => {
      if (this.state === 'idle') {
        this.state = 'mouseover';
        this._render();
        setTimeout(() => {
          if (this.state === 'mouseover') {
            this.state = 'idle';
            this._render();
            this._armMouseover();
          }
        }, 1500); // tweak to actual mouseover.gif duration
      }
    }, delay);
  }

  _clearMouseover() {
    if (this._mouseoverTimer) clearTimeout(this._mouseoverTimer);
    this._mouseoverTimer = null;
  }
}

// --- Debug panel wiring --------------------------------------------
const debugPanel = document.getElementById('debug-panel');
const debugStateEl = document.getElementById('debug-state');
const debugScaleEl = document.getElementById('debug-scale');
const debugOffsetXEl = document.getElementById('debug-offsetX');
const debugOffsetYEl = document.getElementById('debug-offsetY');
let debugMode = false;

function refreshDebugLabels(state) {
  const cfg = fsm.getConfig(state);
  debugStateEl.textContent = state;
  debugScaleEl.textContent = cfg.scale.toFixed(2);
  debugOffsetXEl.textContent = cfg.offsetX;
  debugOffsetYEl.textContent = cfg.offsetY;
}

function toggleDebugMode() {
  debugMode = !debugMode;
  debugPanel.classList.toggle('visible', debugMode);
  window.buddyBridge.setInteractive(debugMode);
  if (debugMode) refreshDebugLabels(fsm.state);
}

debugPanel.addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.id === 'debug-reset') {
    fsm.resetConfig(fsm.state);
  } else if (btn.dataset.adj) {
    fsm.adjustConfig(fsm.state, { [btn.dataset.adj]: parseFloat(btn.dataset.delta) });
  }
  refreshDebugLabels(fsm.state);
});

// --- Wire up ------------------------------------------------------
const img = document.getElementById('fluttershy');
const stage = document.getElementById('stage');
const fsm = new FluttershyFSM(img, stage, (state) => {
  if (debugMode) refreshDebugLabels(state);
  window.buddyBridge.reportState(state);
});

// Report her screen-space bounds to the main process whenever she moves,
// so main.js can tell when the real OS cursor is hovering over her (that's
// what makes the window briefly interactive for grab-and-drag).
function reportBounds() {
  const rect = img.getBoundingClientRect();
  window.buddyBridge.reportBounds({
    left: rect.left, top: rect.top, width: rect.width, height: rect.height,
  });
}
const _origRender = fsm._render.bind(fsm);
fsm._render = () => { _origRender(); reportBounds(); };
reportBounds();

// --- Grab and drag ---------------------------------------------------
let isDragging = false;
let dragOffsetX = 0;
let dragOffsetY = 0;

img.addEventListener('mousedown', (e) => {
  isDragging = true;
  window.buddyBridge.setDragging(true);
  fsm.startDrag();
  const rect = img.getBoundingClientRect();
  dragOffsetX = e.clientX - rect.left;
  dragOffsetY = rect.bottom - e.clientY;
  e.preventDefault();
});

window.addEventListener('mousemove', (e) => {
  if (!isDragging) return;
  const stageRect = stage.getBoundingClientRect();
  const newX = e.clientX - dragOffsetX;
  const newY = stageRect.height - e.clientY - dragOffsetY;
  fsm.dragTo(newX, newY);
});

window.addEventListener('mouseup', () => {
  if (!isDragging) return;
  isDragging = false;
  window.buddyBridge.setDragging(false);
  fsm.endDrag();
});

// Movement input currently arrives as discrete key-down events from main.js
// (temporary stand-in for continuous commands from the web console socket).
// Simulate "holding" a direction with a short repeat loop per keydown.
let hMoveInterval = null;
function startHorizontal(dir) {
  if (hMoveInterval) return;
  fsm.moveHorizontal(dir);
  hMoveInterval = setInterval(() => fsm.moveHorizontal(dir), TICK_MS);
}
function stopHorizontal() {
  clearInterval(hMoveInterval);
  hMoveInterval = null;
  maybeStopMoving();
}

let vMoveInterval = null;
function startVertical(dir) {
  if (vMoveInterval) return;
  fsm.moveVertical(dir);
  vMoveInterval = setInterval(() => fsm.moveVertical(dir), TICK_MS);
}
function stopVertical() {
  clearInterval(vMoveInterval);
  vMoveInterval = null;
  maybeStopMoving();
}

// Only settle into idle/fly_idle once BOTH axes have released — otherwise
// diagonal flight would flicker back to the hover animation mid-move.
function maybeStopMoving() {
  if (!hMoveInterval && !vMoveInterval) fsm.stopMoving();
}

// main.js can't reliably detect key-up (globalShortcut only gives discrete
// "pressed" events), so a press fakes "holding" with a short repeat burst
// that auto-releases unless the same key fires again within the window.
// This goes away once input is driven by real mousedown/mouseup from the
// web console's on-screen buttons.
let hReleaseTimer = null;
let vReleaseTimer = null;

window.buddyBridge.onInput((payload) => {
  switch (payload.type) {
    case 'moveStart':
      if (payload.axis === 'x') {
        startHorizontal(payload.dir);
        clearTimeout(hReleaseTimer);
        hReleaseTimer = setTimeout(stopHorizontal, 250);
      }
      if (payload.axis === 'y') {
        if (fsm.isFlying) {
          startVertical(payload.dir);
          clearTimeout(vReleaseTimer);
          vReleaseTimer = setTimeout(stopVertical, 250);
        } else if (payload.dir === 1) {
          fsm.upperButton();
        } else {
          fsm.lowerButton();
        }
      }
      break;
    case 'moveStop':
      if (payload.axis === 'x') stopHorizontal();
      if (payload.axis === 'y') stopVertical();
      break;
    case 'point':
      fsm.point();
      break;
    case 'toggleDebug':
      toggleDebugMode();
      break;
  }
});
