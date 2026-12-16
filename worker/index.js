export { Room } from './room.js';

// Single fixed room for now — one friend, one owner. Adding more friends
// later means deriving this id from the friend's own key instead.
const ROOM_NAME = 'default-room';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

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
