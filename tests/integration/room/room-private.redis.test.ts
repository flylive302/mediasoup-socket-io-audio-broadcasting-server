// Real Redis at MSAB_TEST_REDIS_URL, else REDIS_HOST/REDIS_PORT db 15. When none answers:
// skipped LOUDLY, but FAILS when CI is set. Own ids per test, own keys deleted, never a flush.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, type TestContext } from "vitest";
import { Redis } from "ioredis";
import {
  acceptIfNotOlder,
  ROOM_UPDATED_VERSION_KEY,
  VERSION_TTL_SECONDS,
} from "@src/infrastructure/event-ordering.js";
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
  keys.push(key, `room:lock-note:${roomId}`, ROOM_UPDATED_VERSION_KEY(roomId));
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

describe("the time of the event guards the stored lock — real Redis", () => {
  const [EARLY, LATE] = [1_798_000_000_000, 1_798_000_001_000];

  async function locked(skip: TestContext["skip"], isPrivate: boolean, versionMs: number) {
    const repo = new RoomStateRepository(requireRedis(skip));
    const { roomId } = freshRoom();
    await repo.save(liveState(roomId));
    expect(await repo.setPrivate(roomId, isPrivate, versionMs)).toBe(true);
    return { repo, roomId };
  }

  it("keeps the exact time through the other writers of the state", async ({ skip }) => {
    const { repo, roomId } = await locked(skip, true, EARLY + 123);
    await repo.adjustParticipantCount(roomId, 1);

    expect(await repo.get(roomId)).toMatchObject({ isPrivate: true, privateVersionMs: EARLY + 123 });
  });

  it("an older event is refused and changes nothing; a newer one is stored", async ({ skip }) => {
    const { repo, roomId } = await locked(skip, true, LATE);

    expect(await repo.setPrivate(roomId, false, EARLY)).toBe(false);
    expect(await repo.get(roomId)).toMatchObject({ isPrivate: true, privateVersionMs: LATE });
    expect(await repo.setPrivate(roomId, false, LATE + 1_000)).toBe(true);
    expect(await repo.get(roomId)).toMatchObject({ isPrivate: false });
  });

  it("two events of one second: the later write wins, but the retry of an unlock never does", async ({ skip }) => {
    const { repo, roomId } = await locked(skip, true, EARLY);

    expect(await repo.setPrivate(roomId, false, EARLY, true)).toBe(false);
    expect(await repo.setPrivate(roomId, false, EARLY)).toBe(true);
    expect(await repo.setPrivate(roomId, true, EARLY, true)).toBe(true);
  });

  it("an event with no time is stored, and the last known time stays", async ({ skip }) => {
    const { repo, roomId } = await locked(skip, true, EARLY);

    expect(await repo.setPrivate(roomId, false)).toBe(true);
    expect(await repo.get(roomId)).toMatchObject({ isPrivate: false, privateVersionMs: EARLY });
  });

  it("a Room with no state yet: an older event does not replace the newer one", async ({ skip }) => {
    const repo = new RoomStateRepository(requireRedis(skip));
    const { roomId } = freshRoom();
    const lookupStartedAtMs = await repo.clockMs();
    expect(await repo.setPrivate(roomId, true, LATE)).toBe(true);
    expect(await repo.setPrivate(roomId, false, EARLY)).toBe(false);

    await repo.save(liveState(roomId));
    await repo.setPrivateFromLookup(roomId, false, lookupStartedAtMs);
    expect(await repo.get(roomId)).toMatchObject({ isPrivate: true, privateVersionMs: LATE });
  });

  describe("when the stored lock has no time (a lookup set it)", () => {
    async function lookedUp(skip: TestContext["skip"], isPrivate: boolean, acceptedMs: number | null) {
      const repo = new RoomStateRepository(requireRedis(skip));
      const { roomId } = freshRoom();
      await repo.save({ ...liveState(roomId), isPrivate });
      if (acceptedMs !== null) {
        await acceptIfNotOlder(redis!, ROOM_UPDATED_VERSION_KEY(roomId), acceptedMs);
      }
      return { repo, roomId };
    }

    it.for([
      ["an unlock, a newer room.updated was accepted: dropped", false, EARLY, LATE, false],
      ["an unlock, its own event is the last accepted: stored", false, EARLY, EARLY, true],
      ["an unlock, no event is known (Redis was down): stored", false, EARLY, null, true],
      ["an unlock with no time proves nothing: dropped", false, null, null, false],
      ["a lock, a newer room.updated was accepted: stored", true, EARLY, LATE, true],
      ["a lock with no time: stored", true, null, LATE, true],
    ] as const)("the retry of %s", async ([, isPrivate, versionMs, acceptedMs, isStored], { skip }) => {
      const { repo, roomId } = await lookedUp(skip, !isPrivate, acceptedMs);

      expect(await repo.setPrivate(roomId, isPrivate, versionMs, true)).toBe(isStored);
      expect(await repo.get(roomId)).toMatchObject({ isPrivate: isStored ? isPrivate : !isPrivate });
    });

    // Its command can reach Redis long after it was sent: ioredis sends it again on a reconnect.
    it.for([
      ["an unlock, a newer room.updated was accepted: dropped", false, EARLY, LATE, false],
      ["an unlock, its own event is the last accepted: stored", false, EARLY, EARLY, true],
      ["an unlock, only an older room.updated was accepted: stored", false, LATE, EARLY, true],
      ["an unlock with no time: stored", false, null, LATE, true],
      ["a lock, a newer room.updated was accepted: stored", true, EARLY, LATE, true],
    ] as const)("the first try of %s", async ([, isPrivate, versionMs, acceptedMs, isStored], { skip }) => {
      const { repo, roomId } = await lookedUp(skip, !isPrivate, acceptedMs);

      expect(await repo.setPrivate(roomId, isPrivate, versionMs)).toBe(isStored);
      expect(await repo.get(roomId)).toMatchObject({ isPrivate: isStored ? isPrivate : !isPrivate });
    });
  });

  describe("a stored write keeps the last accepted room.updated up to date", () => {
    it.for([
      ["none is known: set", null, EARLY],
      ["an older one is known: raised", EARLY - 1_000, EARLY],
      ["a newer one is known: not lowered", LATE, LATE],
    ] as const)("%s", async ([, acceptedMs, expectedMs], { skip }) => {
      const repo = new RoomStateRepository(requireRedis(skip));
      const { roomId } = freshRoom();
      const marker = ROOM_UPDATED_VERSION_KEY(roomId);
      await repo.save(liveState(roomId));
      if (acceptedMs !== null) await acceptIfNotOlder(redis!, marker, acceptedMs, 60);

      expect(await repo.setPrivate(roomId, true, EARLY)).toBe(true);

      expect(await redis!.get(marker)).toBe(String(expectedMs));
      const ttl = await redis!.ttl(marker);
      if (expectedMs === EARLY) expect(ttl).toBeGreaterThan(VERSION_TTL_SECONDS - 10);
      expect(ttl).toBeLessThanOrEqual(expectedMs === EARLY ? VERSION_TTL_SECONDS : 60);
    });

    it("a refused unlock and a write with no time leave it as it is", async ({ skip }) => {
      const { repo, roomId } = await locked(skip, true, LATE);

      expect(await repo.setPrivate(roomId, false, EARLY)).toBe(false);
      expect(await repo.setPrivate(roomId, true)).toBe(true);
      expect(await redis!.get(ROOM_UPDATED_VERSION_KEY(roomId))).toBe(String(LATE));
    });

    it("a lock whose event was never noted still stops a late unlock", async ({ skip }) => {
      const repo = new RoomStateRepository(requireRedis(skip));
      const { roomId } = freshRoom();
      expect(await repo.setPrivate(roomId, true, LATE)).toBe(true);
      await repo.save({ ...liveState(roomId), isPrivate: true });

      expect(await repo.setPrivate(roomId, false, EARLY, true)).toBe(false);
      expect(await repo.get(roomId)).toMatchObject({ isPrivate: true });
    });
  });

  it("the answer of a lookup never creates a missing state", async ({ skip }) => {
    const repo = new RoomStateRepository(requireRedis(skip));
    const { roomId, key } = freshRoom();

    await repo.setPrivateFromLookup(roomId, true, await repo.clockMs());
    expect(await redis!.exists(key)).toBe(0);
  });

  describe("the answer of a lookup against a lock", () => {
    const pause = () => new Promise((resolve) => setTimeout(resolve, 30));

    it("locked after the lookup began, answer stored late: the lock stays", async ({ skip }) => {
      const repo = new RoomStateRepository(requireRedis(skip));
      const { roomId } = freshRoom();
      await repo.save(liveState(roomId));
      const lookupStartedAtMs = await repo.clockMs();
      expect(await repo.setPrivate(roomId, true, EARLY)).toBe(true);
      await pause();

      await repo.setPrivateFromLookup(roomId, false, lookupStartedAtMs);
      expect(await repo.get(roomId)).toMatchObject({ isPrivate: true, privateVersionMs: EARLY });
    });

    it.for([
      ["a known start: the newer answer is stored", true, false],
      ["an unknown start: the lock stays", false, true],
    ] as const)("locked before the lookup, %s", async ([, startIsKnown, isPrivate], { skip }) => {
      const { repo, roomId } = await locked(skip, true, EARLY);
      await pause();
      const lookupStartedAtMs = startIsKnown ? await repo.clockMs() : null;

      await repo.setPrivateFromLookup(roomId, false, lookupStartedAtMs);
      expect(await repo.get(roomId)).toMatchObject({ isPrivate });
    });

    it("no lock is noted and the start is unknown: the answer is stored", async ({ skip }) => {
      const repo = new RoomStateRepository(requireRedis(skip));
      const { roomId } = freshRoom();
      await repo.save(liveState(roomId));

      await repo.setPrivateFromLookup(roomId, true, null);
      expect(await repo.get(roomId)).toMatchObject({ isPrivate: true });
    });

    // ioredis can send a command again minutes later, after a dead connection is noticed.
    it.for([
      ["public: not stored", false, true],
      ["private: stored", true, false],
    ] as const)("stored so late that the note of a lock can be gone, %s", async ([, answer, before], { skip }) => {
      const { repo, roomId } = await locked(skip, before, EARLY);
      await redis!.del(`room:lock-note:${roomId}`);
      const anHourAgoMs = (await repo.clockMs()) - 3_600_000;

      await repo.setPrivateFromLookup(roomId, answer, anHourAgoMs);
      expect(await repo.get(roomId)).toMatchObject({ isPrivate: true });
    });
  });
});
