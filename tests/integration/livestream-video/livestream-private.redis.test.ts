// Two servers on one real Redis: the Room lives on B, A takes the Laravel event. A mock `io` has
// no second box, so only this can see a lock that never leaves A.
// Skipped locally without Redis; FAILS without one when CI is set.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type * as mediasoup from "mediasoup";
import { createAdapter } from "@socket.io/redis-adapter";
import { Redis } from "ioredis";
import { Server } from "socket.io";
import { io as connectClient } from "socket.io-client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFanoutClaimKey } from "@src/infrastructure/event-dedup.js";
import type { LaravelEvent } from "@src/integrations/laravel/types.js";
import { startWorkers, stopWorkers, vp8RtpParameters } from "./harness.js";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const workers = vi.hoisted(() => [] as mediasoup.types.Worker[]);
vi.mock("@src/infrastructure/worker.manager.js", () => ({
  WorkerManager: class {
    initialize = async () => {};
    setOnWorkerDied = () => {};
    getLeastLoadedWorker = (excludePid?: number) => workers.find((w) => w.pid !== excludePid);
    getWebRtcServer = () => null;
    incrementRouterCount = () => {};
    decrementRouterCount = () => {};
  },
}));
vi.mock("@src/domains/gift/giftHandler.js", () => ({
  GiftHandler: class {
    handle = () => {};
  },
}));
vi.mock("@src/auth/middleware.js", () => ({
  authMiddleware: (
    socket: { data: Record<string, unknown>; handshake: { auth: { userId: number } } },
    next: () => void,
  ) => {
    const id = socket.handshake.auth.userId;
    socket.data.user = { id, name: `User ${id}`, equipped_badges: [] };
    next();
  },
}));
vi.mock("@src/domains/broadcast/hls-uploader.js", () => ({ R2HlsUploader: class {} }));
interface Run {
  roomId: string;
  running: boolean;
  onLive(): void;
}
const runs = vi.hoisted(() => [] as Run[]);
vi.mock("@src/domains/livestream-video/hls/livestream-packager.js", () => ({
  LivestreamPackager: class {
    private readonly run: Run;
    constructor({ roomId, onLive }: { roomId: string; onLive(): void }) {
      this.run = { roomId, running: false, onLive };
      runs.push(this.run);
    }
    start = async () => {
      this.run.running = true;
    };
    stop = async () => {
      this.run.running = false;
    };
  },
}));

const url =
  process.env.MSAB_TEST_REDIS_URL ??
  `redis://${process.env.REDIS_HOST ?? "127.0.0.1"}:${process.env.REDIS_PORT ?? "6379"}/15`;
const inCI = Boolean(process.env.CI) && process.env.CI !== "false" && process.env.CI !== "0";
const WAIT = { timeout: 3_000, interval: 50 };
/** Longer than any test, so that only the message between the boxes can explain a pass. */
const NO_RECHECK_MS = 60_000;
const RECHECK_MS = 400;

const owners = new Map<string, number>();
/** The Rooms that Laravel says are private when it is asked. */
const lockedInLaravel = new Set<string>();
/** Runs while Laravel is asked about the Room, before it answers. */
const duringLookup = new Map<string, () => Promise<unknown>>();
let redis: Redis | null = null;
let boxA: Box;
let boxB: Box;
type Box = Awaited<ReturnType<typeof startBox>>;

/** On its own copy of the modules: the config, and so the instance id, is per process. */
async function startBox(instanceId: string, adapterKey: string) {
  vi.resetModules();
  const { config } = await import("@src/config/index.js");
  Object.assign(config, {
    INSTANCE_ID: instanceId,
    AFFINITY_ENABLED: true,
    CASCADE_ENABLED: false,
    LIVESTREAM_VIDEO_ENABLED: true,
    LIVESTREAM_HLS_ENABLED: true,
    LIVESTREAM_HLS_LOCK_RECHECK_MS: NO_RECHECK_MS,
    // Every Viewer is an HLS Viewer.
    LIVESTREAM_WEBRTC_VIEWER_LIMIT: 0,
    HLS_PUBLIC_BASE_URL: "https://cdn.test",
  });
  const { initializeSocket } = await import("@src/socket/index.js");
  const { RoomRegistry } = await import("@src/domains/room/room-registry.js");
  const { logger } = await import("@src/infrastructure/logger.js");
  const http = createServer();
  const durable = new Redis(url);
  const pub = new Redis(url);
  const sub = pub.duplicate();
  const io = new Server(http, { adapter: createAdapter(pub, sub, { key: adapterKey }) });
  const context = await initializeSocket(io, durable);
  const registry = new RoomRegistry(durable, logger);
  context.roomRegistry = registry;
  context.roomManager.setRoomRegistry(registry);
  // It walks every Room of the shared test db, also those of other runs.
  context.autoCloseJob.stop();
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  return {
    instanceId,
    config,
    io,
    context,
    registry,
    address: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    async stop() {
      context.presenceService.stop();
      context.roomManager.stopOwnershipHeartbeat();
      context.roomManager.stopLivestreamRooms();
      context.laravelClient.stopPruner();
      await io.close();
      await context.livestreamHls.whenIdle();
      await context.statusCoalescer.stop();
      await Promise.allSettled([durable.quit(), pub.quit(), sub.quit()]);
    },
  };
}

beforeAll(async () => {
  const probe = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 1500 });
  probe.on("error", () => {});
  try {
    await probe.connect();
    await probe.ping();
    redis = probe;
  } catch {
    probe.disconnect();
    console.warn(`\n⚠️  livestream-private.redis.test.ts: no Redis at ${url}\n`);
    return;
  }
  workers.push(...(await startWorkers()));
  vi.stubGlobal("fetch", async (input: string) => {
    const roomId = /\/rooms\/(\d+)$/.exec(new URL(input).pathname)?.[1];
    if (roomId) await duringLookup.get(roomId)?.();
    const is_private = lockedInLaravel.has(roomId ?? "");
    const body = roomId
      ? { owner_id: owners.get(roomId), max_seats: null, kind: "livestream", is_private }
      : { success: true };
    return new Response(JSON.stringify(body), { status: 200 });
  });
  const run = randomUUID();
  const adapterKey = `msab-test-private-${run}`;
  boxA = await startBox(`box-a-${run}`, adapterKey);
  boxB = await startBox(`box-b-${run}`, adapterKey);
});

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  runs.length = 0;
});
afterAll(async () => {
  if (redis) await Promise.all([boxA.stop(), boxB.stop()]);
  stopWorkers();
  vi.unstubAllGlobals();
  await redis?.quit();
});

async function openApp(userId: number) {
  const socket = connectClient(boxB.address, {
    transports: ["websocket"],
    forceNew: true,
    reconnection: false,
    auth: { userId },
  });
  cleanups.push(() => socket.close());
  const heard: unknown[] = [];
  socket.on("room:playbackChanged", (payload: unknown) => heard.push(payload));
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  return {
    heard,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    join: (roomId: string): Promise<any> => socket.timeout(5_000).emitWithAck("room:join", { roomId }),
  };
}

/** The ids of a new public Room and its Host, and the removal of every key they leave. */
function newRoom() {
  const base = Date.now() * 100;
  const [roomId, hostId] = [String(base), base + 1];
  owners.set(roomId, hostId);
  cleanups.push(async () => {
    await boxB.context.roomManager.evictLocalRoom(roomId);
    // Lets the disconnects of the closed apps write their last keys.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const keys = await redis!.keys(`*${String(base).slice(0, -1)}*`);
    if (keys.length > 0) await redis!.del(...keys);
    owners.delete(roomId);
    lockedInLaravel.delete(roomId);
    duringLookup.delete(roomId);
  });
  return { roomId, hostId };
}

/** A live Room with two HLS Viewers and a running playlist, all of it on box B. */
async function liveRoomOnB() {
  const { roomId, hostId } = newRoom();
  const host = await openApp(hostId);
  expect((await host.join(roomId)).playback.tier).toBe("webrtc");
  expect(await boxA.registry.getOwner(roomId)).toBe(boxB.instanceId);
  const cluster = boxB.context.roomManager.getRoom(roomId)!;
  const leg = await cluster.router!.createPlainTransport({
    listenInfo: { protocol: "udp", ip: "127.0.0.1" },
    comedia: true,
  });
  const picture = await leg.produce({
    kind: "video",
    rtpParameters: vp8RtpParameters(),
    appData: { userId: hostId, livestreamVideo: true },
  });
  await cluster.registerVideoProducer(picture, hostId);
  boxB.context.roomManager.livestreamHostAway.pictureStarted(roomId);

  const viewers = [await openApp(hostId + 1), await openApp(hostId + 2)];
  for (const viewer of viewers) {
    expect((await viewer.join(roomId)).playback).toEqual({ tier: "hls", hlsUrl: null });
  }
  await vi.waitFor(() => expect(runs).toHaveLength(1), WAIT);
  runs[0]!.onLive();
  const told = (hlsUrl: unknown) => ({ roomId, playback: { tier: "hls", hlsUrl } });
  const everyViewerHeardLast = (hlsUrl: unknown) =>
    vi.waitFor(() => {
      for (const { heard } of viewers) expect(heard.at(-1)).toEqual(told(hlsUrl));
    }, WAIT);
  await everyViewerHeardLast(expect.stringContaining(`/live/${roomId}/`));

  expect(boxA.context.roomManager.getRoom(roomId)).toBeUndefined();
  expect(boxA.io.sockets.sockets.size).toBe(0);
  return { roomId, viewers, everyViewerHeardLast };
}

/** One box takes the event, as with a queue. */
async function ingest(box: Box, roomId: string, type: "private" | "public", atMs = Date.now()) {
  const event: LaravelEvent = {
    event: "room.updated",
    user_id: null,
    room_id: Number(roomId),
    payload: { room_id: Number(roomId), room: { id: Number(roomId), type, max_seats: 15 } },
    timestamp: new Date(atMs).toISOString(),
    correlation_id: randomUUID(),
  };
  const claimKey = buildFanoutClaimKey(event);
  cleanups.push(() => (claimKey ? redis!.del(claimKey) : undefined));
  await box.context.eventRouter.route(event);
}

const storedFlag = async (roomId: string) =>
  (await boxB.context.roomManager.state.get(roomId))?.isPrivate;

function requireRedis(skip: () => void) {
  if (redis) return;
  if (inCI) throw new Error("CI must provide a Redis (MSAB_TEST_REDIS_URL)");
  skip();
}

describe("the lock of a live Room reaches the box that runs its packager", { timeout: 20_000 }, () => {
  it("locked on A: B stops the stream, tells the HLS Viewers, and starts nothing again", async ({ skip }) => {
    requireRedis(skip);
    const { roomId, viewers, everyViewerHeardLast } = await liveRoomOnB();

    await ingest(boxA, roomId, "private");
    await vi.waitFor(async () => expect(await storedFlag(roomId)).toBe(true), WAIT);

    await everyViewerHeardLast(null);
    await boxB.context.livestreamHls.whenIdle(roomId);
    expect(runs.map((run) => run.running)).toEqual([false]);
    // Longer than the controller's periodic check.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(runs).toHaveLength(1);
    for (const { heard } of viewers) expect(heard).toHaveLength(2);
  });

  it("unlocked on A after a lock B heard: B serves HLS again", async ({ skip }) => {
    requireRedis(skip);
    const { roomId, everyViewerHeardLast } = await liveRoomOnB();
    await ingest(boxB, roomId, "private");
    await everyViewerHeardLast(null);

    await ingest(boxA, roomId, "public");
    await vi.waitFor(async () => expect(await storedFlag(roomId)).toBe(false), WAIT);

    await vi.waitFor(() => expect(runs.map((run) => run.running)).toEqual([false, true]), WAIT);
    runs[1]!.onLive();
    await everyViewerHeardLast(expect.stringContaining(`/live/${roomId}/`));
    expect((await (await openApp(Number(roomId) + 4)).join(roomId)).playback).toEqual({
      tier: "hls",
      hlsUrl: expect.stringContaining(`/live/${roomId}/`),
    });
  });
});

describe("no message between the boxes: B finds the lock by itself", { timeout: 20_000 }, () => {
  beforeEach(() => {
    if (!redis) return;
    for (const box of [boxA, boxB]) {
      box.config.LIVESTREAM_HLS_LOCK_RECHECK_MS = RECHECK_MS;
      const relay = vi.spyOn(box.io, "serverSideEmit").mockReturnValue(true);
      cleanups.push(() => {
        relay.mockRestore();
        box.config.LIVESTREAM_HLS_LOCK_RECHECK_MS = NO_RECHECK_MS;
      });
    }
  });
  const periods = (count: number) =>
    new Promise((resolve) => setTimeout(resolve, count * RECHECK_MS));
  const hls = () => boxB.context.livestreamHls;

  /** Redis refuses every write of the lock by this box, until the returned call. */
  function breakLockWrites(box: Box) {
    const writes = vi
      .spyOn(box.context.roomManager.state, "setPrivate")
      .mockRejectedValue(new Error("redis down"));
    cleanups.push(() => writes.mockRestore());
    return writes;
  }

  it("locked on A: B stops the stream and tells the HLS Viewers; unlocked on A: it comes back", async ({ skip }) => {
    requireRedis(skip);
    const { roomId, everyViewerHeardLast } = await liveRoomOnB();
    const heard = vi.spyOn(hls(), "onPrivateChanged");
    cleanups.push(() => heard.mockRestore());

    await ingest(boxA, roomId, "private");
    await everyViewerHeardLast(null);
    await hls().whenIdle(roomId);
    expect(runs.map((run) => run.running)).toEqual([false]);
    expect(hls().isPrivate(roomId)).toBe(true);

    await ingest(boxA, roomId, "public");
    await vi.waitFor(() => expect(runs.map((run) => run.running)).toEqual([false, true]), WAIT);
    expect(hls().isPrivate(roomId)).toBe(false);
    expect(heard).not.toHaveBeenCalled();
  });

  it("a lock that B heard, unlocked on A: B serves HLS again", async ({ skip }) => {
    requireRedis(skip);
    const { roomId, everyViewerHeardLast } = await liveRoomOnB();
    await ingest(boxB, roomId, "private");
    await everyViewerHeardLast(null);
    await periods(2);
    expect(runs).toHaveLength(1);

    await ingest(boxA, roomId, "public");
    await vi.waitFor(() => expect(runs.map((run) => run.running)).toEqual([false, true]), WAIT);
  });

  it("a lock that B heard but could not store: B keeps it, and stores it when Redis is back", async ({ skip }) => {
    requireRedis(skip);
    const { roomId, everyViewerHeardLast } = await liveRoomOnB();
    const writes = breakLockWrites(boxB);
    await ingest(boxB, roomId, "private");
    await everyViewerHeardLast(null);

    await periods(6);
    expect(await storedFlag(roomId)).toBe(false);
    expect(hls().isPrivate(roomId)).toBe(true);
    expect(runs).toHaveLength(1);

    writes.mockRestore();
    await vi.waitFor(async () => expect(await storedFlag(roomId)).toBe(true), WAIT);
  });

  it("an unlock that A could not store: the Room stays private until the retry, then B serves HLS", async ({ skip }) => {
    requireRedis(skip);
    const { roomId, everyViewerHeardLast } = await liveRoomOnB();
    await ingest(boxB, roomId, "private");
    await everyViewerHeardLast(null);
    const writes = breakLockWrites(boxA);
    await ingest(boxA, roomId, "public");
    await periods(4);
    expect(hls().isPrivate(roomId)).toBe(true);

    writes.mockRestore();
    await vi.waitFor(() => expect(runs.map((run) => run.running)).toEqual([false, true]), WAIT);
    expect(await storedFlag(roomId)).toBe(false);
  });

  it("an unlock that A could not store, then a lock on B before the Room has a state: it stays locked", async ({ skip }) => {
    requireRedis(skip);
    const { roomId, hostId } = newRoom();
    const unlockedAtMs = Date.now();
    const writes = breakLockWrites(boxA);
    await ingest(boxA, roomId, "public", unlockedAtMs);
    await vi.waitFor(() => expect(writes).toHaveBeenCalled(), WAIT);
    await ingest(boxB, roomId, "private", unlockedAtMs + 1_000);
    await vi.waitFor(async () => expect(await redis!.exists(`room:lock-note:${roomId}`)).toBe(1), WAIT);
    lockedInLaravel.add(roomId);
    await periods(1);
    await (await openApp(hostId)).join(roomId);
    const state = await boxB.context.roomManager.state.get(roomId);
    expect(state).toMatchObject({ isPrivate: true });
    expect(state).not.toHaveProperty("privateVersionMs");

    writes.mockRestore();
    const retry = vi.spyOn(boxA.context.roomManager.state, "setPrivate");
    cleanups.push(() => retry.mockRestore());
    await vi.waitFor(() => expect(retry).toHaveBeenCalled(), WAIT);
    expect(await retry.mock.results[0]!.value).toBe(false);
    await periods(2);

    expect(await storedFlag(roomId)).toBe(true);
    expect(boxA.io.serverSideEmit).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it.for([
    ["a new Room", false],
    ["a Room that has a stored state", true],
  ] as const)("%s, locked on A while B asks Laravel, which still says public: private", async ([, hasState], { skip }) => {
    requireRedis(skip);
    const { roomId, hostId } = newRoom();
    if (hasState) {
      await boxA.context.roomManager.state.save({
        id: roomId,
        status: "ACTIVE",
        participantCount: 0,
        seatCount: 15,
        seatCountSource: "laravel",
        mode: "interactive",
        isPrivate: false,
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
      });
    }
    duringLookup.set(roomId, async () => {
      const stored = vi.spyOn(boxA.context.roomManager.state, "setPrivate");
      await ingest(boxA, roomId, "private");
      await vi.waitFor(() => expect(stored).toHaveBeenCalledTimes(1), WAIT);
      await stored.mock.results[0]!.value;
      stored.mockRestore();
    });

    await (await openApp(hostId)).join(roomId);

    expect(await storedFlag(roomId)).toBe(true);
    const viewer = await (await openApp(hostId + 1)).join(roomId);
    expect(viewer.playback).toEqual({ tier: "webrtc", hlsUrl: null });
  });

  it("locked on A during B's lookup, and B's write of the answer reaches Redis late: private", async ({ skip }) => {
    requireRedis(skip);
    const { roomId, hostId } = newRoom();
    const state = boxB.context.roomManager.state;
    const store = state.setPrivateFromLookup.bind(state);
    // The arguments are fixed when the box sends; Redis runs the command later.
    const lateWrite = vi.spyOn(state, "setPrivateFromLookup").mockImplementation(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      await store(...args);
    });
    cleanups.push(() => lateWrite.mockRestore());
    const lockedAtMs = Date.now();
    duringLookup.set(roomId, () => boxA.context.roomManager.state.setPrivate(roomId, true, lockedAtMs));

    await (await openApp(hostId)).join(roomId);
    await lateWrite.mock.results[0]!.value;

    expect(await state.get(roomId)).toMatchObject({ isPrivate: true, privateVersionMs: lockedAtMs });
  });

  it("a lock from before the lookup does not win over Laravel's newer answer", async ({ skip }) => {
    requireRedis(skip);
    const { roomId, hostId } = newRoom();
    await ingest(boxA, roomId, "private");
    await vi.waitFor(async () => expect(await redis!.exists(`room:lock-note:${roomId}`)).toBe(1), WAIT);
    await periods(1);

    await (await openApp(hostId)).join(roomId);

    expect(await storedFlag(roomId)).toBe(false);
  });
});
