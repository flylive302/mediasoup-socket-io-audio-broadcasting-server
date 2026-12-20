// Registers a Room's owner with the Laravel stub so MSAB sees it as a Livestream.
import { DEFAULT_STUB_PORT } from './laravel-stub.mjs';

// The stub runs beside MSAB: same host as target.url.
export function stubUrl(targetUrl) {
  return `http://${new URL(targetUrl).hostname}:${process.env.LARAVEL_STUB_PORT ?? DEFAULT_STUB_PORT}`;
}

export async function registerOwner(targetUrl, roomId, ownerId) {
  const key = process.env.LOAD_INTERNAL_KEY;
  if (!key) throw new Error('LOAD_INTERNAL_KEY (= the stub\'s LARAVEL_INTERNAL_KEY) is required to register Livestream Rooms.');
  const res = await fetch(`${stubUrl(targetUrl)}/__harness/rooms/${encodeURIComponent(roomId)}/owner`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-key': key },
    body: JSON.stringify({ ownerId }),
  });
  if (!res.ok) throw new Error(`Laravel stub refused owner registration for ${roomId}: ${res.status}`);
}
