export { Room } from './room.js';

// Single fixed room for now — one friend, one owner. Adding more friends
// later means deriving this id from the friend's own key instead.
const ROOM_NAME = 'default-room';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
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

    // Plain HTTP endpoint: either side asks for ICE servers before a stream.
    if (url.pathname === '/ice') {
      const key = url.searchParams.get('key');
      const token = url.searchParams.get('token');
      const ok =
        (env.FRIEND_KEY && key === env.FRIEND_KEY) ||
        (env.OWNER_TOKEN && token === env.OWNER_TOKEN);
      if (!ok) return json({ error: 'unauthorized' }, 401);
      return json({ iceServers: await getIceServers(env) });
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('This endpoint only accepts WebSocket connections.', { status: 400 });
    }

    let role;
    if (url.pathname === '/connect/friend') {
      const key = url.searchParams.get('key');
      if (!env.FRIEND_KEY || key !== env.FRIEND_KEY) {
        return new Response('Invalid friend key', { status: 401 });
      }
      role = 'friend';
    } else if (url.pathname === '/connect/owner') {
      const token = url.searchParams.get('token');
      if (!env.OWNER_TOKEN || token !== env.OWNER_TOKEN) {
        return new Response('Invalid owner token', { status: 401 });
      }
      role = 'owner';
    } else {
      return new Response('Unknown endpoint', { status: 404 });
    }

    const id = env.ROOM.idFromName(ROOM_NAME);
    const room = env.ROOM.get(id);

    // Forward into the Durable Object, tagging the already-verified role
    // so room.js never has to see the actual key/token.
    const forwardUrl = new URL(request.url);
    forwardUrl.searchParams.set('role', role);
    return room.fetch(new Request(forwardUrl, request));
  },
};
