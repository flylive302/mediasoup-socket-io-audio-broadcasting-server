#!/usr/bin/env node
// Stand-in for Laravel's internal API during a video run (MSAB calls it with
// X-Internal-Key). Mirrors only what MSAB reads:
//   getRoomData  GET  /api/v1/internal/rooms/{room}            → { owner_id, max_seats, kind }
//   Go Live      GET  /api/v1/internal/rooms/{room}/go-live/{user} → { allowed, code }
// A Room is a Livestream only once the harness registers its owner; any other
// Room id answers as an ordinary Audio Room (join-cost Room).
//
// Harness side: POST /__harness/rooms/{room}/owner {"ownerId": n} with the same key.
// Run: LARAVEL_INTERNAL_KEY=<key> [LARAVEL_STUB_PORT=3040] node laravel-stub.mjs

import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

export const DEFAULT_STUB_PORT = 3040;
const AUDIO_ROOM_OWNER_ID = 1;

export function startLaravelStub({ port = DEFAULT_STUB_PORT, internalKey, host = '0.0.0.0', log = console.log }) {
  if (!internalKey || internalKey.length < 32) throw new Error('LARAVEL_INTERNAL_KEY (>=32 chars) is required.');
  const owners = new Map(); // roomId → owner user id
  const unknown = new Set();

  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const server = createServer((req, res) => {
    if (req.headers['x-internal-key'] !== internalKey) return json(res, 401, { message: 'Unauthorized' });
    const url = new URL(req.url, 'http://stub');
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const readBody = () =>
      new Promise((resolve) => {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => resolve(raw));
      });

    if (parts[0] === '__harness' && parts[1] === 'rooms' && parts[3] === 'owner' && req.method === 'POST') {
      return readBody().then((raw) => {
        const ownerId = Number(JSON.parse(raw || '{}').ownerId);
        if (!Number.isFinite(ownerId)) return json(res, 400, { message: 'ownerId must be a number' });
        owners.set(parts[2], ownerId);
        json(res, 200, { ok: true });
      });
    }

    if (parts[0] !== 'api' || parts[1] !== 'v1' || parts[2] !== 'internal') return json(res, 404, {});
    const [, , , a, b, c, d] = parts;

    if (a === 'rooms' && b && !c && req.method === 'GET') {
      const ownerId = owners.get(b);
      return json(res, 200, {
        owner_id: ownerId ?? AUDIO_ROOM_OWNER_ID,
        max_seats: null,
        kind: ownerId === undefined ? 'audio' : 'livestream',
      });
    }
    if (a === 'rooms' && b && c === 'go-live' && d) {
      const ownerId = owners.get(b);
      if (ownerId === undefined) return json(res, 200, { allowed: false, code: 'not_livestream_room' });
      return json(res, 200, String(ownerId) === d ? { allowed: true, code: null } : { allowed: false, code: 'not_room_owner' });
    }
    if (a === 'rooms' && c === 'members' && parts[6] === 'role') {
      return json(res, 200, { role: String(owners.get(b)) === d ? 'owner' : 'member' });
    }
    if (a === 'rooms' && c === 'cascade-info') return json(res, 200, {});
    if (a === 'users' && b === 'revoked') return json(res, 200, { revoked: [], server_time: Math.floor(Date.now() / 1000) });
    // Fire-and-forget writes MSAB makes (room status, heartbeat, pin, drain, gift batch).
    if (req.method === 'POST') return readBody().then(() => json(res, 200, { success: true }));

    const key = `${req.method} ${url.pathname}`;
    if (!unknown.has(key)) {
      unknown.add(key);
      log(`laravel-stub: unhandled ${key}`);
    }
    json(res, 404, { message: 'stub: not handled' });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.LARAVEL_STUB_PORT ?? DEFAULT_STUB_PORT);
  startLaravelStub({ port, internalKey: process.env.LARAVEL_INTERNAL_KEY }).then(() =>
    console.log(`laravel-stub listening on ${port}`)
  );
}
