// Real Redis at MSAB_TEST_REDIS_URL, else REDIS_HOST/REDIS_PORT db 15. When none answers:
// skipped LOUDLY, but FAILS when CI is set. Own ids per test, own keys deleted, never a flush.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, type TestContext } from "vitest";
import { Redis } from "ioredis";
import { RoomStateRepository } from "@src/domains/room/roomState.js";
import type { RoomState } from "@src/domains/room/types.js";

const url =
  process.env.MSAB_TEST_REDIS_URL ??
  `redis://${process.env.REDIS_HOST ?? "127.0.0.1"}:${process.env.REDIS_PORT ?? "6379"}/15`;
/** GitHub Actions sets CI=true; treat an explicit "false"/"0" as unset. */
const inCI = Boolean(process.env.CI) && process.env.CI !== "false" && process.env.CI !== "0";

let redis: Redis | null = null;

/** Skip loudly locally; FAIL in CI. Call first in every test. */
function requireRedis(skip: TestContext["skip"]): Redis {
  if (redis) return redis;
  if (inCI) {
    throw new Error(`room-private.redis.test.ts: no Redis answered at ${url} and CI is set.`);
  }
  return skip();
}

beforeAll(async () => {
  const probe = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 1500 });
  try {
    await probe.connect();
    await probe.ping();
    redis = probe;
  } catch {
    probe.disconnect();
    console.warn(
      `\n⚠️  room-private.redis.test.ts ${inCI ? "FAILING (CI is set)" : "SKIPPED"} — no Redis at ${url}. ` +
        `Set MSAB_TEST_REDIS_URL to run it.\n`,
    );
  }
});

const keys: string[] = [];
afterEach(async () => {
  if (redis && keys.length > 0) await redis.del(...keys.splice(0));
});
afterAll(async () => {
  await redis?.quit();
});

function freshRoom(): { roomId: string; key: string } {
  const roomId = randomUUID();
  const key = `room:state:${roomId}`;
  keys.push(key);
  return { roomId, key };
}

const liveState = (id: string): RoomState => ({
  id,
  status: "ACTIVE",
  participantCount: 7,
  seatCount: 1,
  seatCountSource: "laravel",
  mode: "broadcast",
  liveStartedAt: 1_798_000_000_123,
  createdAt: 1_797_999_999_001,
  lastActivityAt: 1_798_000_000_456,
});

describe("RoomStateRepository.setPrivate — real Redis", () => {
  it("locks and unlocks as a real boolean and keeps every other field", async ({ skip }) => {
    const repo = new RoomStateRepository(requireRedis(skip));
    const { roomId, key } = freshRoom();
    await repo.save(liveState(roomId));

    await repo.setPrivate(roomId, true);
    expect(await repo.get(roomId)).toEqual({ ...liveState(roomId), isPrivate: true });

    await repo.setPrivate(roomId, false);
    expect(await repo.get(roomId)).toEqual({ ...liveState(roomId), isPrivate: false });
    expect(await redis!.ttl(key)).toBeGreaterThan(0);
  });

  it("the lock outlives the other writers of the same state", async ({ skip }) => {
    const repo = new RoomStateRepository(requireRedis(skip));
    const { roomId } = freshRoom();
    await repo.save(liveState(roomId));
    await repo.setPrivate(roomId, true);

    await repo.adjustParticipantCount(roomId, 1);
    await repo.reconcileParticipantCount(roomId, 3);
    await repo.setMode(roomId, "interactive");

    expect(await repo.get(roomId)).toMatchObject({
      isPrivate: true,
      participantCount: 3,
      mode: "interactive",
    });
  });

  it("never creates a missing key", async ({ skip }) => {
    const repo = new RoomStateRepository(requireRedis(skip));
    const { roomId, key } = freshRoom();

    await repo.setPrivate(roomId, true);
    await repo.setPrivate(roomId, false);
    expect(await redis!.exists(key)).toBe(0);
  });
});
