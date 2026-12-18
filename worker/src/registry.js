// The friend list. One instance of this Durable Object (named "registry")
// holds every friend the owner added from the console: a short random id,
// a display name, and that friend's secret key. index.js talks to it with
// small JSON requests, so adding a friend never needs a redeploy or any
// hand-edited secret.

const MAX_FRIENDS = 50;

function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export class Registry {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const { op, name, id } = await request.json();
    const friends = (await this.state.storage.get('friends')) || {};

    switch (op) {
      // Internal: everything including keys, used by index.js for auth lookups.
      case 'all':
        return json(friends);

      case 'add': {
        const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 32);
        if (!clean) return json({ error: 'Enter a name first' }, 400);
        if (Object.keys(friends).length >= MAX_FRIENDS) return json({ error: 'Friend limit reached' }, 400);
        const newId = randomHex(4);
        const key = randomHex(24); // 192 bits
        friends[newId] = { name: clean, key, created: Date.now() };
        await this.state.storage.put('friends', friends);
        return json({ id: newId, name: clean, key });
      }

      case 'remove': {
        if (!friends[id]) return json({ error: 'No such friend' }, 404);
        delete friends[id];
        await this.state.storage.put('friends', friends);
        return json({ ok: true });
      }

      default:
        return json({ error: 'bad op' }, 400);
    }
  }
}
