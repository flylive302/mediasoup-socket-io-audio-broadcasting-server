/**
 * The `livestream:entry` claim script against a REAL Redis: once per user per
 * Room, and a per-Room cap whose overflow is dropped with its dedupe key kept.
 *
 * Address: MSAB_TEST_REDIS_URL, else REDIS_HOST/REDIS_PORT db 15. Skipped LOUDLY
 * when no Redis answers. Each test uses its own room id and deletes only its
 * own keys; the db is never flushed.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { Redis } from "ioredis";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  claimLivestreamEntry,
  livestreamEntryKey,
  livestreamEntryWindowKey,
  LIVESTREAM_ENTRY_WINDOW_MS,
} from "@src/domains/livestream-video/livestream-entry.redis.js";

const url =
  process.env.MSAB_TEST_REDIS_URL ??
  `redis://${process.env.REDIS_HOST ?? "127.0.0.1"}:${process.env.REDIS_PORT ?? "6379"}/15`;

let redis: Redis | null = null;
let available = false;

beforeAll(async () => {
  const probe = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 1500 });
  try {
    await probe.connect();
    await probe.ping();
    redis = probe;
    available = true;
  } catch {
    probe.disconnect();
    // eslint-disable-next-line no-console
    console.warn(
      `\n⚠️  livestream-entry.redis.test.ts SKIPPED — no Redis at ${url}. ` +
        `Set MSAB_TEST_REDIS_URL to run the entry claim suite.\n`,
    );
  }
});

afterAll(async () => {
  await redis?.quit();
});

let roomCounter = 0;
const usedKeys: string[] = [];
function freshRoom(): string {
  const id = `test-entry-${Date.now()}-${++roomCounter}`;
  usedKeys.push(livestreamEntryWindowKey(id));
  return id;
}
function track(roomId: string, userId: number): void {
  usedKeys.push(livestreamEntryKey(roomId, userId));
}

afterEach(async () => {
  if (redis && usedKeys.length) await redis.del(...usedKeys);
  usedKeys.length = 0;
});

const TTL = 300;
const MAX = 2;

describe("claimLivestreamEntry (real Redis)", () => {
  it("first join sends; the dedupe key holds the configured TTL", async (ctx) => {
    if (!available || !redis) return ctx.skip();
    const room = freshRoom();
    track(room, 1);

    expect(await claimLivestreamEntry(redis, room, 1, TTL, MAX)).toBe("send");
    const ttl = await redis.ttl(livestreamEntryKey(room, 1));
    expect(ttl).toBeGreaterThan(TTL - 5);
    expect(ttl).toBeLessThanOrEqual(TTL);
  });

  it("a second join by the same user in the same Room is a duplicate and spends no cap", async (ctx) => {
    if (!available || !redis) return ctx.skip();
    const room = freshRoom();
    track(room, 1);
    track(room, 2);

    expect(await claimLivestreamEntry(redis, room, 1, TTL, MAX)).toBe("send");
    expect(await claimLivestreamEntry(redis, room, 1, TTL, MAX)).toBe("duplicate");
    expect(await claimLivestreamEntry(redis, room, 2, TTL, MAX)).toBe("send");
  });

  it("the same user in another Room is a fresh entry", async (ctx) => {
    if (!available || !redis) return ctx.skip();
    const a = freshRoom();
    const b = freshRoom();
    track(a, 1);
    track(b, 1);

    expect(await claimLivestreamEntry(redis, a, 1, TTL, MAX)).toBe("send");
    expect(await claimLivestreamEntry(redis, b, 1, TTL, MAX)).toBe("send");
  });

  it("over the cap in one window: dropped, and the dedupe key stays so it never retries", async (ctx) => {
    if (!available || !redis) return ctx.skip();
    const room = freshRoom();
    for (const id of [1, 2, 3, 4]) track(room, id);

    const results = await Promise.all(
      [1, 2, 3, 4].map((id) => claimLivestreamEntry(redis!, room, id, TTL, MAX)),
    );
    expect(results.filter((r) => r === "send")).toHaveLength(MAX);
    expect(results.filter((r) => r === "capped")).toHaveLength(2);

    const capped = [1, 2, 3, 4].filter((_, i) => results[i] === "capped");
    for (const id of capped) {
      expect(await redis.exists(livestreamEntryKey(room, id))).toBe(1);
      expect(await claimLivestreamEntry(redis, room, id, TTL, MAX)).toBe("duplicate");
    }
  });

  it("the window is one second and opens again after it", async (ctx) => {
    if (!available || !redis) return ctx.skip();
    const room = freshRoom();
    for (const id of [1, 2, 3]) track(room, id);

    await claimLivestreamEntry(redis, room, 1, TTL, MAX);
    const pttl = await redis.pttl(livestreamEntryWindowKey(room));
    expect(pttl).toBeGreaterThan(0);
    expect(pttl).toBeLessThanOrEqual(LIVESTREAM_ENTRY_WINDOW_MS);

    await claimLivestreamEntry(redis, room, 2, TTL, MAX);
    await new Promise((r) => setTimeout(r, LIVESTREAM_ENTRY_WINDOW_MS + 50));
    expect(await claimLivestreamEntry(redis, room, 3, TTL, MAX)).toBe("send");
  });
});

describe("livestream entry keys", () => {
  it("live under the Room's own key prefix", () => {
    expect(livestreamEntryKey("42", 7)).toBe("room:42:livestreamEntry:7");
    expect(livestreamEntryWindowKey("42")).toBe("room:42:livestreamEntryRate");
  });
});
