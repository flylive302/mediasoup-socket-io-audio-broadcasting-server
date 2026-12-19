import type { Redis } from "ioredis";

export const LIVESTREAM_ENTRY_WINDOW_MS = 1_000;

export type EntryClaim = "send" | "duplicate" | "capped";

export function livestreamEntryKey(roomId: string, userId: number): string {
  return `room:${roomId}:livestreamEntry:${userId}`;
}

export function livestreamEntryWindowKey(roomId: string): string {
  return `room:${roomId}:livestreamEntryRate`;
}

// One script so the dedupe write and the window count cannot be split by a
// rival join. A capped entry keeps its dedupe key: it is dropped, never retried.
// The window starts at its first entry, so it needs no clock shared by the fleet.
const CLAIM_ENTRY_LUA = `
  if not redis.call('SET', KEYS[1], '1', 'NX', 'EX', ARGV[1]) then
    return 0
  end
  local n = redis.call('INCR', KEYS[2])
  if n == 1 then
    redis.call('PEXPIRE', KEYS[2], ARGV[2])
  end
  if n > tonumber(ARGV[3]) then
    return 2
  end
  return 1
`;

/** One Redis round trip; "send" only for the first entry inside the dedupe TTL and under the cap. */
export async function claimLivestreamEntry(
  redis: Redis,
  roomId: string,
  userId: number,
  dedupeTtlSec: number,
  maxPerWindow: number,
): Promise<EntryClaim> {
  const reply = (await redis.eval(
    CLAIM_ENTRY_LUA,
    2,
    livestreamEntryKey(roomId, userId),
    livestreamEntryWindowKey(roomId),
    String(dedupeTtlSec),
    String(LIVESTREAM_ENTRY_WINDOW_MS),
    String(maxPerWindow),
  )) as number;
  if (reply === 1) return "send";
  return reply === 2 ? "capped" : "duplicate";
}
