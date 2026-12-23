// Real Redis at MSAB_TEST_REDIS_URL, else REDIS_HOST/REDIS_PORT db 15; skipped LOUDLY when
// none answers. Own ids per test, own keys deleted, never a flush.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Redis } from "ioredis";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// A cluster needs live mediasoup workers; nothing here is about media.
vi.mock("@src/domains/media/roomMediaCluster.js", () => ({
  RoomMediaCluster: class {
    audioObserver = null;
    initialize = async () => {};
    close = async () => {};
  },
}));

import { RoomManager } from "@src/domains/room/roomManager.js";
import { RoomRegistry } from "@src/domains/room/room-registry.js";
import { RoomStateRepository } from "@src/domains/room/roomState.js";
import { StatusCoalescer } from "@src/domains/room/status-coalescer.js";
import { SeatRepository } from "@src/domains/seat/seat.repository.js";
import { config } from "@src/config/index.js";
import { logger } from "@src/infrastructure/logger.js";

const url =
  process.env.MSAB_TEST_REDIS_URL ??
  `redis://${process.env.REDIS_HOST ?? "127.0.0.1"}:${process.env.REDIS_PORT ?? "6379"}/15`;

let redisA: Redis | null = null;
let redisB: Redis | null = null;

beforeAll(async () => {
  const probe = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 1500 });
  try {
    await probe.connect();
    await probe.ping();
    redisA = probe;
    redisB = probe.duplicate({ lazyConnect: false });
  } catch {
    probe.disconnect();
    console.warn(
      `\n⚠️  release-room-claims.redis.test.ts SKIPPED — no Redis at ${url}. ` +
        `Set MSAB_TEST_REDIS_URL to run it.\n`,
    );
  }
});

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(async () => {
  await Promise.all([redisA?.quit(), redisB?.quit()]);
});

const ownerKey = (roomId: string) => `cascade:room:${roomId}:owner`;

function twoBoxes(a: Redis, b: Redis) {
  const run = randomUUID();
  const roomId = (name: string) => {
    const id = `${run}-${name}`;
    cleanups.push(() =>
      a.del(
        ownerKey(id),
        `cascade:room:${id}:origin`,
        `cascade:room:${id}:edges`,
        `room:state:${id}`,
        `room:${id}:seats`,
        `room:${id}:locked_seats`,
        `room:${id}:seat:user:7`,
      ),
    );
    return id;
  };
  return {
    roomId,
    A: { id: `i-a-${run}`, registry: new RoomRegistry(a, logger) },
    B: { id: `i-b-${run}`, registry: new RoomRegistry(b, logger) },
  };
}

describe("RoomRegistry.releaseOwnership (real Redis)", () => {
  it("lets another box win the claim at once", async (ctx) => {
    if (!redisA || !redisB) return ctx.skip();
    const { roomId, A, B } = twoBoxes(redisA, redisB);
    const rooms = [roomId("one"), roomId("two")];
    for (const room of rooms) await A.registry.claimOwnership(room, A.id);
    expect(await B.registry.claimOwnership(rooms[0]!, B.id)).toEqual({ won: false, owner: A.id });

    expect(await A.registry.releaseOwnership(rooms, A.id)).toEqual({ rooms: 2, released: 2, failed: 0 });

    for (const room of rooms) {
      expect(await B.registry.claimOwnership(room, B.id)).toEqual({ won: true, owner: B.id });
    }
  });

  it("leaves another box's claim and its expiry alone in a mixed list", async (ctx) => {
    if (!redisA || !redisB) return ctx.skip();
    const { roomId, A, B } = twoBoxes(redisA, redisB);
    const mine = roomId("mine");
    const theirs = roomId("theirs");
    const alsoMine = roomId("also-mine");
    await A.registry.claimOwnership(mine, A.id);
    await B.registry.claimOwnership(theirs, B.id);
    await A.registry.claimOwnership(alsoMine, A.id);
    const expiresAt = await redisB.pexpiretime(ownerKey(theirs));
    expect(expiresAt).toBeGreaterThan(Date.now());

    expect(await A.registry.releaseOwnership([mine, theirs, alsoMine], A.id)).toEqual({
      rooms: 3,
      released: 2,
      failed: 0,
    });

    expect(await B.registry.getOwner(theirs)).toBe(B.id);
    expect(await redisB.pexpiretime(ownerKey(theirs))).toBe(expiresAt);
    expect(await B.registry.getOwner(mine)).toBeNull();
    expect(await B.registry.getOwner(alsoMine)).toBeNull();
  });

  it("undoes a heartbeat reclaim that was sent just before it", async (ctx) => {
    if (!redisA || !redisB) return ctx.skip();
    const { roomId, A, B } = twoBoxes(redisA, redisB);
    const room = roomId("expired");

    const refresh = A.registry.refreshOwnership(room, A.id, { allowReclaim: true });
    const release = A.registry.releaseOwnership([room], A.id);

    expect(await refresh).toBe("reclaimed");
    expect(await release).toEqual({ rooms: 1, released: 1, failed: 0 });
    expect(await B.registry.getOwner(room)).toBeNull();
  });

  it("keeps the origin info, the Room state and the Seats", async (ctx) => {
    if (!redisA || !redisB) return ctx.skip();
    const redis = redisA;
    const { roomId, A } = twoBoxes(redisA, redisB);
    const room = roomId("kept");
    await A.registry.claimOwnership(room, A.id);
    await A.registry.registerOrigin(room, {
      instanceId: A.id,
      ip: "10.0.0.1",
      port: 3030,
      listenerCount: 0,
    });
    await new RoomStateRepository(redis).save({
      id: room,
      status: "ACTIVE",
      participantCount: 3,
      seatCount: 15,
      mode: "interactive",
      createdAt: 1,
      lastActivityAt: 2,
    });
    const seats = new SeatRepository(redis);
    expect(await seats.takeSeat(room, "7", 2, 15)).toMatchObject({ success: true });
    expect(await seats.lockSeat(room, 5)).toMatchObject({ success: true });

    const snapshot = async () => ({
      origin: await redis.get(`cascade:room:${room}:origin`),
      state: await redis.get(`room:state:${room}`),
      seats: await redis.hgetall(`room:${room}:seats`),
      locked: await redis.smembers(`room:${room}:locked_seats`),
      userSeat: await redis.get(`room:${room}:seat:user:7`),
    });
    const before = await snapshot();
    expect(before).toEqual({
      origin: expect.stringContaining(A.id),
      state: expect.stringContaining(room),
      seats: { "2": expect.stringContaining("7") },
      locked: ["5"],
      userSeat: "2",
    });

    expect(await A.registry.releaseOwnership([room], A.id)).toEqual({ rooms: 1, released: 1, failed: 0 });

    expect(await snapshot()).toEqual(before);
  });
});

describe("a close that runs after the release (real Redis, real RoomManager)", () => {
  function managerFor(redis: Redis, registry: RoomRegistry) {
    const emit = vi.fn();
    const laravel = { updateRoomStatus: vi.fn(async () => {}) };
    const manager = new RoomManager(
      { setOnWorkerDied: vi.fn() } as never,
      redis,
      { to: () => ({ emit }) } as never,
      laravel as never,
      new StatusCoalescer(laravel as never, logger),
      new SeatRepository(redis),
    );
    manager.setRoomRegistry(registry);
    cleanups.push(() => manager.stopOwnershipHeartbeat());
    return { manager, emit, laravel };
  }

  it("leaves the new owner's claim, Room state and Seats alone", async (ctx) => {
    if (!redisA || !redisB) return ctx.skip();
    const b = redisB;
    const { roomId, A, B } = twoBoxes(redisA, b);
    const room = roomId("taken-over");
    const box = managerFor(redisA, A.registry);
    await A.registry.claimOwnership(room, config.INSTANCE_ID);
    await box.manager.getOrCreateRoom(room);

    expect(await box.manager.releaseOwnership()).toEqual({ rooms: 1, released: 1, failed: 0 });
    expect(await B.registry.claimOwnership(room, B.id)).toEqual({ won: true, owner: B.id });
    expect(await new SeatRepository(b).takeSeat(room, "7", 2, 15)).toMatchObject({
      success: true,
    });

    const snapshot = async () => ({
      owner: await b.get(ownerKey(room)),
      state: await b.get(`room:state:${room}`),
      seats: await b.hgetall(`room:${room}:seats`),
      userSeat: await b.get(`room:${room}:seat:user:7`),
    });
    const before = await snapshot();
    expect(before).toEqual({
      owner: B.id,
      state: expect.stringContaining(room),
      seats: { "2": expect.stringContaining("7") },
      userSeat: "2",
    });
    box.laravel.updateRoomStatus.mockClear();

    await box.manager.closeRoom(room, "inactivity");

    expect(await snapshot()).toEqual(before);
    expect(box.emit).not.toHaveBeenCalled();
    expect(box.laravel.updateRoomStatus).not.toHaveBeenCalled();
  });
});
