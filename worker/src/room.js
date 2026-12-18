// A Room holds exactly two WebSocket connections — one "owner" (the web
// console) and one "friend" (the Electron client) — and relays messages
// between them verbatim. Auth already happened in index.js before we ever
// get here, so this file just has to plumb messages through and tell each
// side when the other connects/disconnects. index.js creates one Room per
// friend, so rooms never see each other's traffic.

export class Room {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sockets = { owner: null, friend: null };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const role = url.searchParams.get('role'); // 'owner' or 'friend', set by index.js after auth

    // Internal call from index.js when the owner removes a friend: drop the
    // friend's live connection right away instead of waiting for a reconnect.
    if (url.pathname === '/kick') {
      const ws = this.sockets.friend;
      if (ws) { try { ws.close(4001, 'removed'); } catch (e) {} }
      return new Response('ok');
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected a WebSocket connection', { status: 400 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    server.accept();
    this._attach(role, server);

    return new Response(null, { status: 101, webSocket: client });
  }

  _attach(role, ws) {
    const otherRole = role === 'owner' ? 'friend' : 'owner';

    // Replace any previous connection for this role (e.g. a reconnect).
    if (this.sockets[role]) {
      try { this.sockets[role].close(1000, 'replaced by new connection'); } catch (e) {}
    }
    this.sockets[role] = ws;
    this._notify(otherRole, { type: 'peer-connected', role });
    // Also tell the newcomer if the other side is already here — without
    // this, whoever connects second never learns the first one is online.
    if (this.sockets[otherRole]) {
      this._notify(role, { type: 'peer-connected', role: otherRole });
    }

    ws.addEventListener('message', (event) => {
      const other = this.sockets[otherRole];
      if (other) {
        try { other.send(event.data); } catch (e) {}
      }
    });

    const onGone = () => {
      if (this.sockets[role] === ws) {
        this.sockets[role] = null;
        this._notify(otherRole, { type: 'peer-disconnected', role });
      }
    };
    ws.addEventListener('close', onGone);
    ws.addEventListener('error', onGone);
  }

  _notify(role, payload) {
    const ws = this.sockets[role];
    if (ws) {
      try { ws.send(JSON.stringify(payload)); } catch (e) {}
    }
  }
}
