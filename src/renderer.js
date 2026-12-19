// --- Config ---------------------------------------------------------
// Movement is free 2D across the whole screen (no floor, no gravity).
// Speeds are in pixels per second. Flying is just a mode that plays the
// flying sprites and moves twice as fast.
const WALK_SPEED = 90;
const FLY_SPEED = WALK_SPEED * 2;
const TICK_MS = 1000 / 30;

// The console streams a movement vector several times a second while a
// control is held. If nothing arrives for this long (dropped connection,
// phone locked, ...) she stops by herself instead of walking off forever.
const MOVE_TIMEOUT_MS = 600;
const MOVE_DEADZONE = 0.12; // ignore tiny gimbal wobble

// Interaction: where a click lands relative to her. The point is measured
// from her sprite's bounding box (which includes the gif's transparent
// padding), so tune these two if clicks land too far from / too near her hoof.
const INTERACT_FRONT_GAP = 20;    // px beyond the edge she's facing
const INTERACT_HEIGHT_FRAC = 0.6; // 0 = top of the sprite, 1 = bottom
const POINT_MS = 500;             // default length of the point animation

// How long a message bubble takes to fade out completely.
const BUBBLE_FADE_MS = 20 * 1000;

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
  fall: 'assets/fall.gif', // unused now that there's no gravity; kept so the file isn't orphaned
};

// Which direction the source gifs themselves face by default. If she's
// backwards while walking, flip this one value instead of touching the
// flip logic below.
const NATIVE_FACING = 'left'; // 'left' or 'right'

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
  // 'fall' deliberately has no entry: it plays at normal scale, no offset.
};
const CONFIG_STORAGE_KEY = 'fluttershy_sprite_config';

function loadSpriteConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    const config = raw ? JSON.parse(raw) : {};
    // One-time cleanup: the fall sprite used to be forced to 2x. If a nudge
    // for it was ever saved from the debug panel, drop it so it can't bring
    // the scaling back.
    if (!localStorage.getItem(CONFIG_STORAGE_KEY + '_fall_cleared')) {
      delete config.fall;
      saveSpriteConfig(config);
      localStorage.setItem(CONFIG_STORAGE_KEY + '_fall_cleared', '1');
    }
    return config;
  } catch (e) {
    return {};
  }
}

function saveSpriteConfig(config) {
  localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(config));
}

// --- State machine ----------------------------------------------------
// States: idle, walk, fly_idle, fly, sit, lay, sleep, point, mouseover, drag.
// There is no floor and no gravity: she can be anywhere on the screen, walk
// or fly in any direction, and rest wherever she is. Flight is a plain
// on/off mode (this.flight) that picks the flying sprites and doubles speed.
//
// NOTE: window-edge platforms (standing on top of other apps' windows)
// were prototyped and then deliberately dropped — the native OS-window
// library needed for it required a heavy Visual Studio Build Tools
// install with no guarantee of success.
class FluttershyFSM {
  constructor(imgEl, stageEl, onStateChange) {
    this.img = imgEl;
    this.stage = stageEl;
    this.state = 'idle';
    this.facing = 1; // 1 = right, -1 = left
    this.flight = false;
    this.x = 40;
    this.y = 0; // distance from the bottom edge of the screen
    this.move = { x: 0, y: 0 }; // current movement vector, each axis -1..1 (y positive = up)
    this.lastMoveAt = 0;
    this._lastTick = performance.now();
    this.onStateChange = onStateChange || (() => {});

    this.spriteConfig = loadSpriteConfig(); // user overrides, take priority over BUILTIN_SPRITE_CONFIG

    this._idleTimer = null;
    this._mouseoverTimer = null;
    this._reported = null;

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
    return this.flight;
  }

  // Only a friend's cursor holding her takes control away from the console.
  get isControllable() {
    return this.state !== 'drag';
  }

  _restingState() {
    return this.flight ? 'fly_idle' : 'idle';
  }

  // Movement vector from the console (D-pad sends -1/0/1 per axis, the
  // gimbal sends analog values, so speed scales with how far it's pushed).
  // Sent repeatedly while held; a zero vector means "released".
  setMove(x, y) {
    x = Number(x) || 0;
    y = Number(y) || 0;
    const mag = Math.hypot(x, y);
    if (mag > 1) { x /= mag; y /= mag; } // diagonals aren't faster
    if (mag < MOVE_DEADZONE) { x = 0; y = 0; }
    this.move = { x, y };
    this.lastMoveAt = performance.now();
    if (!this.isControllable) return;
    if (this.state === 'point') return; // the point animation finishes first; _endPoint() resumes walking

    if (x === 0 && y === 0) {
      this._settle();
      return;
    }

    // Moving wakes her from any rest pose, straight back to normal.
    this._clearIdleDecay();
    this._clearMouseover();
    if (Math.abs(x) > 0.1) this.facing = x > 0 ? 1 : -1;
    this.state = this.flight ? 'fly' : 'walk';
    this._render();
  }

  // Called ~30x/second. Moves her along the current vector.
  tick() {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this._lastTick) / 1000);
    this._lastTick = now;
    if (this.move.x === 0 && this.move.y === 0) return;

    if (now - this.lastMoveAt > MOVE_TIMEOUT_MS) {
      // Console went quiet: treat it as released.
      this.move = { x: 0, y: 0 };
      this._settle();
      return;
    }
    if (!this.isControllable || this.state === 'point') return;

    const speed = this.flight ? FLY_SPEED : WALK_SPEED;
    this.x += this.move.x * speed * dt;
    this.y += this.move.y * speed * dt;
    this._clampToStage();
    this._render();
  }

  // Stops walking/flying and goes back to the matching idle pose.
  _settle() {
    if (!this.isControllable) return;
    if (this.state === 'walk' || this.state === 'fly') {
      this.state = this._restingState();
      this._render();
      this._armIdleDecay();
      this._armMouseover();
    }
  }

  // Flight on/off. No argument = toggle. Stands her up from any rest pose.
  setFlight(on) {
    if (!this.isControllable) return;
    this.flight = on === undefined ? !this.flight : !!on;
    this._clearIdleDecay();
    this._clearMouseover();
    const moving = this.move.x !== 0 || this.move.y !== 0;
    this.state = moving ? (this.flight ? 'fly' : 'walk') : this._restingState();
    this._render();
    this._armIdleDecay();
    this._armMouseover();
  }

  // One press steps down: anything -> sit -> lay -> sleep. (Sleeping stays
  // asleep.) Resting means landing, so this also turns flight off. Moving
  // resets her to idle, see setMove().
  rest() {
    if (!this.isControllable) return;
    this.move = { x: 0, y: 0 };
    this._clearIdleDecay();
    this._clearMouseover();
    if (this.state === 'sit') this.state = 'lay';
    else if (this.state === 'lay') this.state = 'sleep';
    else if (this.state !== 'sleep') { this.flight = false; this.state = 'sit'; }
    this._render();
    this._armIdleDecay();
  }

  // Plays the point animation for `ms`, then returns to whatever she was
  // doing. Used whenever the console clicks or starts/stops holding the mouse.
  // Works from any pose (not while being dragged); movement pauses meanwhile.
  point(ms = POINT_MS) {
    if (!this.isControllable) return;
    this._clearMouseover();
    this._clearIdleDecay();
    if (this.state !== 'point') {
      this._prePoint = this.state;
      this.state = 'point';
      this._render();
    }
    clearTimeout(this._pointTimer);
    this._pointTimer = setTimeout(() => this._endPoint(), Math.max(100, Number(ms) || POINT_MS));
  }

  _endPoint() {
    this._pointTimer = null;
    if (this.state !== 'point') return; // something else (drag, flight, rest...) already took over
    const moving = (this.move.x !== 0 || this.move.y !== 0) &&
      performance.now() - this.lastMoveAt <= MOVE_TIMEOUT_MS;
    if (moving) this.state = this.flight ? 'fly' : 'walk';
    else if (['sit', 'lay', 'sleep'].includes(this._prePoint)) this.state = this._prePoint;
    else this.state = this._restingState();
    this._render();
    this._armIdleDecay();
    this._armMouseover();
  }

  // Grabbed by a friend's cursor.
  startDrag() {
    this.move = { x: 0, y: 0 };
    this._clearMouseover();
    this._clearIdleDecay();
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

  // Released: she simply stays where she was put (no gravity).
  endDrag() {
    this.move = { x: 0, y: 0 };
    this.state = this._restingState();
    this._render();
    this._armIdleDecay();
    this._armMouseover();
  }

  // ---- internals ----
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

    // Report state AND flight mode, so the console's buttons stay accurate.
    const key = `${this.state}|${this.flight}`;
    if (key !== this._reported) {
      this._reported = key;
      this.onStateChange(this.state, this.flight);
    }
  }

  // After 10 idle minutes she sits, then lays down, then sleeps (one step
  // per interval). Only while grounded-idle; flying never decays.
  _armIdleDecay() {
    this._clearIdleDecay();
    if (!['idle', 'sit', 'lay'].includes(this.state)) return;
    const step = () => {
      if (this.state === 'mouseover') { // brief transient: check again shortly
        this._idleTimer = setTimeout(step, 2000);
        return;
      }
      const next = { idle: 'sit', sit: 'lay', lay: 'sleep' }[this.state];
      if (!next) return;
      this.state = next;
      this._render();
      this._armIdleDecay();
    };
    this._idleTimer = setTimeout(step, IDLE_STEP_MS);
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

// --- Message bubble ------------------------------------------------------
// Text from the console pops up above her and fades out over BUBBLE_FADE_MS.
// A new message replaces the old one. The bubble follows her as she moves.
let bubble = null;

function positionBubble() {
  if (!bubble) return;
  const rect = img.getBoundingClientRect(); // already includes scale/flip
  const w = bubble.offsetWidth;
  const h = bubble.offsetHeight;
  let left = rect.left + rect.width / 2 - w / 2;
  left = Math.max(8, Math.min(stage.clientWidth - w - 8, left));
  bubble.style.left = `${left}px`;
  bubble.style.top = `${Math.max(8, rect.top - h - 8)}px`;
}

function say(text) {
  text = String(text || '').trim().slice(0, 300);
  if (!text) return;
  if (bubble) bubble.remove();
  const el = document.createElement('div');
  el.className = 'bubble';
  el.textContent = text; // textContent, never innerHTML: it's arbitrary text
  stage.appendChild(el);
  bubble = el;
  positionBubble();
  el.style.animation = `bubble-fade ${BUBBLE_FADE_MS}ms linear forwards`;
  el.addEventListener('animationend', () => {
    el.remove();
    if (bubble === el) bubble = null;
  });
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
const fsm = new FluttershyFSM(img, stage, (state, flying) => {
  if (debugMode) refreshDebugLabels(state);
  window.buddyBridge.reportState(state, flying);
});
setInterval(() => fsm.tick(), TICK_MS);

// Report her screen-space bounds to the main process whenever she moves,
// so main.js can tell when the real OS cursor is hovering over her (that's
// what makes the window briefly interactive for grab-and-drag).
// The spot just in front of her (in window coordinates), where interaction
// clicks land: past the edge she's facing, a bit below the top of her sprite.
function frontPoint(rect) {
  const x = fsm.facing === 1 ? rect.left + rect.width + INTERACT_FRONT_GAP : rect.left - INTERACT_FRONT_GAP;
  return { x, y: rect.top + rect.height * INTERACT_HEIGHT_FRAC };
}

function reportBounds() {
  const rect = img.getBoundingClientRect();
  window.buddyBridge.reportBounds({
    left: rect.left, top: rect.top, width: rect.width, height: rect.height,
    front: frontPoint(rect),
  });
}
const _origRender = fsm._render.bind(fsm);
fsm._render = () => { _origRender(); reportBounds(); positionBubble(); };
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

// --- "Interaction is on" indicator ----------------------------------------
// Always visible while the friend has allowed remote interaction (F8), so
// it's never happening invisibly. Also shows why F8 didn't work, and that
// the friend took the mouse back.
const interactBadge = document.getElementById('interact-badge');
let interactBadgeTimer = null;
function updateInteractBadge(st) {
  clearTimeout(interactBadgeTimer);
  const flash = (text, ms) => {
    interactBadge.textContent = text;
    interactBadge.className = 'note';
    interactBadgeTimer = setTimeout(() => updateInteractBadge({ ...st, event: null }), ms);
  };
  if (st.event === 'failed' || st.event === 'unsupported') return flash('Interaction unavailable: ' + (st.reason || 'not supported'), 8000);
  if (st.event === 'takeover') return flash('You took the mouse back.', 3000);
  if (!st.allowed) { interactBadge.textContent = ''; interactBadge.className = ''; return; }
  interactBadge.textContent = st.mouseMode
    ? '🖱 remote cursor control (move your mouse to take it back, F8 = off)'
    : '🖱 interaction allowed (F8 = off)';
  interactBadge.className = 'on';
}

// --- Input from the web console ---------------------------------------
// (The old keyboard stand-in controls are gone; everything arrives over the
// relay now and is forwarded here by main.js.)
window.buddyBridge.onInput((payload) => {
  switch (payload.type) {
    case 'move':
      fsm.setMove(payload.x, payload.y);
      break;
    case 'flight':
      fsm.setFlight(payload.on); // on/off from the console; undefined would toggle
      break;
    case 'rest':
      fsm.rest();
      break;
    case 'point':
      fsm.point(payload.ms);
      break;
    case 'presence':
      document.body.classList.toggle('away', !payload.here);
      reportBounds(); // her hover area disappears/reappears with her
      break;
    case 'interaction-state':
      updateInteractBadge(payload);
      break;
    case 'say':
      say(payload.text);
      break;
    case 'toggleDebug':
      toggleDebugMode();
      break;
  }
});
