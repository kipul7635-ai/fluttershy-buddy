// Remote interaction: clicking, holding, typing and driving the PC's mouse
// on behalf of the owner. Everything here is gated behind the friend's own
// switch (F8), which is OFF every time the app starts.
//
// Rules that keep it safe:
//  - Nothing runs (not even the input helper process) until F8 turns it on.
//  - F8 off, F9 (pause sharing), the owner disconnecting, the app quitting,
//    or the friend simply moving their real mouse all immediately let go of
//    any held buttons and end mouse mode.
//  - A held button or key is a lease: the console has to keep pinging, or it is
//    released after LEASE_MS, so a dropped connection can't leave a mouse
//    button stuck down.
//
// All positions inside this file are in Electron "DIP" screen coordinates;
// they're converted to physical pixels only at the moment of injection.

const FOLLOW_EPS = 1.5;          // px the front point must move before we re-aim the cursor
const CURSOR_SPEED = 900;        // px/s at full gimbal deflection in mouse mode
const CURSOR_DEADZONE = 0.12;
const CURSOR_MSG_TIMEOUT_MS = 600; // console went quiet in mouse mode -> stop the cursor
const LEASE_MS = 3000;           // held buttons are released if no ping arrives for this long
const TAKEOVER_PX = 3;           // how far the real cursor may stray before we call it "the friend moved it"
const RECENT_MS = 300;           // injected positions can lag a little behind; accept any recent one
const CLICK_MS = 40;             // time between button-down and button-up of a click
const POINT_MS = 500;            // how long the point animation plays
const TEXT_MAX = 200;
const SIMPLE_KEYS = new Set(['enter', 'backspace', 'tab']);

const { KEYS, MODIFIERS } = require('./input/keys');

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

class InteractionController {
  // opts: createBackend(), checkSupport(), screen{getCursor,toPhysical,getBounds},
  //       getFront(), flashPoint(ms), notify(status), isPaused(), now?, setTimeout?
  constructor(opts) {
    this.o = opts;
    this.now = opts.now || (() => Date.now());
    this.later = opts.setTimeout || ((fn, ms) => setTimeout(fn, ms));

    this.allowed = false;
    this.supported = true;
    this.reason = '';
    this.backend = null;
    this.held = { left: false, right: false };
    this.clicking = { left: false, right: false };
    this.keys = new Set();   // keys currently held down (physical-keyboard capture)
    this.mouseMode = false;
    this.vec = { x: 0, y: 0 };
    this.lastCursorMsg = 0;
    this.lastPing = 0;
    this.virtual = null;   // where mouse mode thinks the cursor is
    this.recent = [];      // positions we injected lately [{p, t}]
    this.last = null;      // last position we injected
    this._lastTick = this.now();
    this._event = null;
  }

  async init() {
    const r = await this.o.checkSupport();
    this.supported = r.ok;
    this.reason = r.ok ? '' : (r.reason || 'Not supported on this machine.');
    this._notify();
  }

  status() {
    return {
      allowed: this.allowed,
      supported: this.supported,
      reason: this.reason,
      held: { ...this.held },
      mouseMode: this.mouseMode,
      event: this._event,
    };
  }

  _notify() {
    const s = this.status();
    this._event = null; // events are one-shot
    this.o.notify(s);
  }

  // ---- the friend's switch (F8) ----
  async toggleAllowed() {
    return this.setAllowed(!this.allowed);
  }

  async setAllowed(on) {
    if (on === this.allowed) return;
    if (!on) {
      this.stopAll('disabled');
      this._stopBackend();
      this.allowed = false;
      this._notify();
      return;
    }
    if (!this.supported) { this._event = 'unsupported'; this._notify(); return; }
    try {
      const backend = this.o.createBackend();
      await backend.start();
      backend.onExit = (why) => this._backendDied(why);
      this.backend = backend;
      this.allowed = true;
      this.reason = '';
    } catch (e) {
      this.backend = null;
      this.allowed = false;
      this.reason = 'Could not start the input helper: ' + (e && e.message ? e.message : e);
      this._event = 'failed';
    }
    this._notify();
  }

  _backendDied(why) {
    this.backend = null;
    this.allowed = false;
    this.held = { left: false, right: false };
    this.clicking = { left: false, right: false };
    this.keys.clear();
    this.mouseMode = false;
    this.vec = { x: 0, y: 0 };
    this.reason = 'The input helper stopped: ' + why;
    this._event = 'failed';
    this._notify();
  }

  _stopBackend() {
    if (this.backend) { try { this.backend.stop(); } catch (e) {} }
    this.backend = null;
  }

  // Call before quitting.
  shutdown() {
    this.stopAll('shutdown');
    this._stopBackend();
    this.allowed = false;
  }

  // ---- messages from the owner's console ----
  handle(msg) {
    if (!this.allowed || !this.backend || this.o.isPaused()) return;
    switch (msg.type) {
      case 'click': this._click(msg.button); break;
      case 'hold': this._hold(msg.button, !!msg.on); break;
      case 'interact-ping': this.lastPing = this.now(); break;
      case 'mouse-mode': this._setMouseMode(!!msg.on); break;
      case 'cursor': this._setCursor(msg.x, msg.y); break;
      case 'type': this._type(msg.text); break;
      case 'key': if (SIMPLE_KEYS.has(msg.key)) this.backend.key(msg.key); break;
      case 'keytap': this._keyTap(msg.key, msg.mods); break;   // press + release, optionally with Ctrl/Alt/Shift/Win held
      case 'keyev': this._keyEv(msg.key, !!msg.down); break;   // raw down/up from the console's physical keyboard
    }
  }

  _btn(b) { return b === 'left' || b === 'right' ? b : null; }

  _click(button) {
    const b = this._btn(button);
    if (!b || this.held[b] || this.clicking[b]) return;
    this._aim();
    this.backend.button(b, true);
    this.clicking[b] = true;
    this.o.flashPoint(POINT_MS);
    this.later(() => {
      if (!this.clicking[b]) return; // already released by stopAll()
      this.clicking[b] = false;
      if (this.backend) this.backend.button(b, false);
    }, CLICK_MS);
  }

  _hold(button, on) {
    const b = this._btn(button);
    if (!b) return;
    if (on && !this.held[b]) {
      this._aim();
      this.backend.button(b, true);
      this.held[b] = true;
      this.lastPing = this.now();
      this.o.flashPoint(POINT_MS);
      this._notify();
    } else if (!on && this.held[b]) {
      this.backend.button(b, false);
      this.held[b] = false;
      this.o.flashPoint(POINT_MS);
      this._notify();
    }
  }

  _type(text) {
    if (typeof text !== 'string') return;
    const clean = text.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, TEXT_MAX);
    if (clean) this.backend.type(clean);
  }

  _validKey(code) {
    return typeof code === 'string' && Object.prototype.hasOwnProperty.call(KEYS, code);
  }

  // One key press, with any modifiers held around it (Ctrl+C, Alt+Tab, ...).
  // Down and up are sent back-to-back from here, so nothing can be left stuck.
  _keyTap(code, mods) {
    if (!this._validKey(code)) return;
    const held = (Array.isArray(mods) ? mods : []).filter((m) => MODIFIERS.includes(m)).slice(0, 4);
    for (const m of held) this.backend.keyEvent(m, true);
    this.backend.keyEvent(code, true);
    this.backend.keyEvent(code, false);
    for (const m of held.reverse()) this.backend.keyEvent(m, false);
  }

  // Raw key state, for forwarding a real keyboard. Held keys are leased like
  // held mouse buttons: the console must keep pinging or they're released.
  _keyEv(code, down) {
    if (!this._validKey(code)) return;
    if (down) {
      this.keys.add(code);
      this.lastPing = this.now();
      this.backend.keyEvent(code, true); // a repeated "down" acts as key repeat
    } else if (this.keys.has(code)) {
      this.keys.delete(code);
      this.backend.keyEvent(code, false);
    }
  }

  _setMouseMode(on) {
    if (on === this.mouseMode) return;
    this.releaseButtons('mode-change'); // switching what the cursor follows: let go first
    this.mouseMode = on;
    this._resetCursorDrive();
    this._notify();
  }

  _setCursor(x, y) {
    if (!this.mouseMode) return;
    x = Number(x) || 0;
    y = Number(y) || 0;
    const mag = Math.hypot(x, y);
    if (mag > 1) { x /= mag; y /= mag; }
    if (mag < CURSOR_DEADZONE) { x = 0; y = 0; }
    this.vec = { x, y };
    this.lastCursorMsg = this.now();
    if (x === 0 && y === 0) this._resetCursorDrive();
  }

  _resetCursorDrive() {
    this.vec = { x: 0, y: 0 };
    this.virtual = null;
    this.last = null;
    this.recent = [];
  }

  // ---- releasing ----
  releaseButtons(reason) {
    let changed = false;
    for (const b of ['left', 'right']) {
      if (this.held[b] || this.clicking[b]) {
        if (this.backend) this.backend.button(b, false);
        this.held[b] = false;
        this.clicking[b] = false;
        changed = true;
      }
    }
    for (const k of this.keys) {
      if (this.backend) this.backend.keyEvent(k, false);
      changed = true;
    }
    this.keys.clear();
    if (changed) { this._event = reason; this._notify(); }
    return changed;
  }

  // Buttons up AND mouse mode off.
  stopAll(reason) {
    const hadMode = this.mouseMode;
    const hadButtons = this.releaseButtons(reason);
    this.mouseMode = false;
    this._resetCursorDrive();
    if (hadMode && !hadButtons) { this._event = reason; this._notify(); }
  }

  _takeover() {
    this.stopAll('takeover');
  }

  // ---- cursor placement ----
  _bounds() { return this.o.screen.getBounds(); }

  _clamp(p) {
    const b = this._bounds();
    return {
      x: Math.min(b.x + b.width - 1, Math.max(b.x, p.x)),
      y: Math.min(b.y + b.height - 1, Math.max(b.y, p.y)),
    };
  }

  _moveTo(p) {
    p = this._clamp({ x: Math.round(p.x), y: Math.round(p.y) });
    const now = this.now();
    // The helper applies moves a moment after we send them, so for the first
    // injection of a drive the real cursor is still at its old position:
    // count that as "expected" too, or it would look like the friend moved it.
    if (!this.recent.length) this.recent.push({ p: this.o.screen.getCursor(), t: now });
    const ph = this.o.screen.toPhysical(p);
    this.backend.move(Math.round(ph.x), Math.round(ph.y));
    this.last = p;
    this.recent.push({ p, t: now });
  }

  // Put the cursor just in front of her (skipped in mouse mode, where the
  // cursor is wherever the owner has driven it).
  _aim() {
    if (this.mouseMode) return;
    const f = this.o.getFront();
    if (f) this._moveTo(f);
  }

  // Has the real cursor wandered away from where we put it? Then the friend
  // is using their mouse, so we back off.
  _tookOver(actual) {
    if (!this.last) return false;
    if (dist(this.last, actual) <= TAKEOVER_PX) return false;
    return !this.recent.some((r) => dist(r.p, actual) <= TAKEOVER_PX);
  }

  // ~60 times a second.
  tick() {
    const now = this.now();
    const dt = Math.min(0.1, (now - this._lastTick) / 1000);
    this._lastTick = now;
    this.recent = this.recent.filter((r) => now - r.t < RECENT_MS);
    if (!this.allowed || !this.backend) return;

    if (this.o.isPaused()) { this.stopAll('paused'); return; }

    const anyHeld = this.held.left || this.held.right || this.keys.size > 0;
    if (anyHeld && now - this.lastPing > LEASE_MS) { this.releaseButtons('lease'); return; }

    if (this.mouseMode) {
      if (this.vec.x === 0 && this.vec.y === 0) return;
      if (now - this.lastCursorMsg > CURSOR_MSG_TIMEOUT_MS) { this._resetCursorDrive(); return; }
      const actual = this.o.screen.getCursor();
      if (this._tookOver(actual)) { this._takeover(); return; }
      if (!this.virtual) this.virtual = { x: actual.x, y: actual.y };
      this.virtual = this._clamp({
        x: this.virtual.x + this.vec.x * CURSOR_SPEED * dt,
        y: this.virtual.y - this.vec.y * CURSOR_SPEED * dt, // her "up" is negative screen y
      });
      this._moveTo(this.virtual);
      return;
    }

    if (this.held.left || this.held.right) {
      // While holding, the cursor stays just in front of her.
      const actual = this.o.screen.getCursor();
      if (this._tookOver(actual)) { this._takeover(); return; }
      const f = this.o.getFront();
      if (!f) return;
      const target = this._clamp(f);
      if (!this.last || dist(target, this.last) > FOLLOW_EPS) this._moveTo(target);
    }
  }
}

module.exports = { InteractionController, LEASE_MS, TAKEOVER_PX, POINT_MS };
