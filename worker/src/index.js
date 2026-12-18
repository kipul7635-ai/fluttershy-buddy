export { Room } from './room.js';
export { Registry } from './registry.js';

// One room per friend. Friends come from two places:
//  1. the Registry Durable Object — added from the console ("Add friend"),
//  2. optionally the older FRIENDS secret (JSON {"id":"key"}) or the single
//     FRIEND_KEY secret, which keep working and can't be removed from the console.
const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

async function registryCall(env, body) {
  const stub = env.REGISTRY.get(env.REGISTRY.idFromName('registry'));
  const res = await stub.fetch('https://registry/', { method: 'POST', body: JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
}

// Returns { id: { key, name, managed } } for every friend.
async function getFriends(env) {
  const map = {};
  if (env.FRIENDS) {
    try {
      const parsed = JSON.parse(env.FRIENDS);
      for (const [id, key] of Object.entries(parsed)) {
        if (ID_RE.test(id) && typeof key === 'string' && key) map[id] = { key, name: id, managed: false };
      }
    } catch (e) { /* malformed secret: behave as if empty */ }
  }
  if (env.FRIEND_KEY && !map.default) map.default = { key: env.FRIEND_KEY, name: 'default', managed: false };
  if (env.REGISTRY) {
    try {
      const { data } = await registryCall(env, { op: 'all' });
      for (const [id, f] of Object.entries(data || {})) map[id] = { key: f.key, name: f.name, managed: true };
    } catch (e) { /* registry unavailable: static friends only */ }
  }
  return map;
}

function friendIdForKey(friends, key) {
  if (!key) return null;
  for (const [id, f] of Object.entries(friends)) if (f.key === key) return id;
  return null;
}

// A "friend code" is everything a friend's app needs in one paste: the
// Worker's address and that friend's key.
function makeFriendCode(origin, key) {
  const b64 = btoa(`${origin}\n${key}`).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return 'FB1.' + b64;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

// Used when no TURN key is configured. STUN alone works when at least one
// side has a friendly NAT, but a phone on mobile data (carrier NAT) often
// needs a TURN relay — see TURN_KEY_ID / TURN_KEY_API_TOKEN below.
const STUN_ONLY = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS },
  });
}

// Hands out ICE servers for WebRTC. If TURN_KEY_ID and TURN_KEY_API_TOKEN
// are set (Cloudflare dashboard -> Realtime -> TURN -> create a key, then add
// both as encrypted variables on this Worker), short-lived TURN credentials
// are minted on every request, so the long-lived token never leaves here.
async function getIceServers(env) {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return STUN_ONLY;
  try {
    const res = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: 86400 }),
      }
    );
    if (!res.ok) return STUN_ONLY;
    const data = await res.json();
    const list = (Array.isArray(data.iceServers) ? data.iceServers : [data.iceServers]).filter(Boolean);
    // Port 53 is blocked by browsers and only causes timeouts, so drop it.
    const cleaned = list.map((s) => ({
      ...s,
      urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u)),
    }));
    return cleaned.length ? cleaned : STUN_ONLY;
  } catch (e) {
    return STUN_ONLY;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    const friends = await getFriends(env);
    const bearer = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    const ownerOk = (t) => !!env.OWNER_TOKEN && (t === env.OWNER_TOKEN || bearer === env.OWNER_TOKEN);

    // Owner asks which friends exist, so the console can open one socket each.
    if (url.pathname === '/friends' && request.method === 'GET') {
      if (!ownerOk(url.searchParams.get('token'))) return json({ error: 'unauthorized' }, 401);
      return json({
        friends: Object.entries(friends).map(([id, f]) => ({ id, name: f.name, removable: f.managed })),
      });
    }

    // Owner-only friend management (console "Add friend" etc.).
    if (url.pathname.startsWith('/friends/') && request.method === 'POST') {
      if (!ownerOk(null)) return json({ error: 'unauthorized' }, 401);
      let body = {};
      try { body = await request.json(); } catch (e) {}

      if (url.pathname === '/friends/add') {
        if (!env.REGISTRY) return json({ error: 'Worker has no REGISTRY binding — redeploy it first' }, 500);
        const { status, data } = await registryCall(env, { op: 'add', name: body.name });
        if (status !== 200) return json({ error: data.error || 'Could not add friend' }, status);
        return json({ id: data.id, name: data.name, code: makeFriendCode(url.origin, data.key) });
      }

      if (url.pathname === '/friends/code') {
        const f = friends[body.id];
        if (!f) return json({ error: 'No such friend' }, 404);
        return json({ code: makeFriendCode(url.origin, f.key) });
      }

      if (url.pathname === '/friends/remove') {
        const f = friends[body.id];
        if (!f) return json({ error: 'No such friend' }, 404);
        if (!f.managed) return json({ error: 'This friend is defined in the Worker secrets (FRIENDS / FRIEND_KEY), so remove them there' }, 400);
        const { status, data } = await registryCall(env, { op: 'remove', id: body.id });
        if (status !== 200) return json({ error: data.error || 'Could not remove friend' }, status);
        // Cut their live connection now rather than waiting for a reconnect.
        try { await env.ROOM.get(env.ROOM.idFromName('room:' + body.id)).fetch(new Request('https://room/kick')); } catch (e) {}
        return json({ ok: true });
      }

      return json({ error: 'not found' }, 404);
    }

    // Plain HTTP endpoint: either side asks for ICE servers before a stream.
    if (url.pathname === '/ice') {
      const ok =
        friendIdForKey(friends, url.searchParams.get('key')) ||
        ownerOk(url.searchParams.get('token'));
      if (!ok) return json({ error: 'unauthorized' }, 401);
      return json({ iceServers: await getIceServers(env) });
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('This endpoint only accepts WebSocket connections.', { status: 400 });
    }

    let role;
    let friendId;
    if (url.pathname === '/connect/friend') {
      friendId = friendIdForKey(friends, url.searchParams.get('key'));
      if (!friendId) return new Response('Invalid friend key', { status: 401 });
      role = 'friend';
    } else if (url.pathname === '/connect/owner') {
      if (!ownerOk(url.searchParams.get('token'))) {
        return new Response('Invalid owner token', { status: 401 });
      }
      friendId = url.searchParams.get('friend');
      if (!friendId) {
        const ids = Object.keys(friends);
        if (ids.length === 1) friendId = ids[0]; // old single-friend consoles
      }
      if (!friendId || !friends[friendId]) return new Response('Unknown friend', { status: 404 });
      role = 'owner';
    } else {
      return new Response('Unknown endpoint', { status: 404 });
    }

    const id = env.ROOM.idFromName('room:' + friendId);
    const room = env.ROOM.get(id);

    // Forward into the Durable Object, tagging the already-verified role
    // so room.js never has to see the actual key/token.
    const forwardUrl = new URL(request.url);
    forwardUrl.searchParams.set('role', role);
    return room.fetch(new Request(forwardUrl, request));
  },
};
