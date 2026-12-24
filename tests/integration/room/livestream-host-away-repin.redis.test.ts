// Real Redis at MSAB_TEST_REDIS_URL, else REDIS_HOST/REDIS_PORT db 15. When none answers:
// skipped LOUDLY, but FAILS when CI is set. Own ids per test, own keys deleted, never a flush.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type TestContext } from "vitest";
import type * as mediasoup from "mediasoup";
import { createAdapter } from "@socket.io/redis-adapter";
import { Redis } from "ioredis";
import { Server } from "socket.io";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";
import { startWorkers, stopWorkers, vp8RtpParameters } from "../livestream-video/harness.js";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
// Two real workers for both boxes: the media is real, only the pool around it is not.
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

const url =
  process.env.MSAB_TEST_REDIS_URL ??
  `redis://${process.env.REDIS_HOST ?? "127.0.0.1"}:${process.env.REDIS_PORT ?? "6379"}/15`;
/** GitHub Actions sets CI=true; treat an explicit "false"/"0" as unset. */
const inCI = Boolean(process.env.CI) && process.env.CI !== "false" && process.env.CI !== "0";

let redis: Redis | null = null;

/** Skip loudly locally; FAIL in CI. Call first in every test. */
function requireRedis(skip: TestContext["skip"]): void {
  if (redis) return;
  if (inCI) {
    throw new Error(
      `livestream-host-away-repin.redis.test.ts: no Redis answered at ${url} and CI is set. CI must ` +
        `provide a Redis (services: redis:7-alpine + MSAB_TEST_REDIS_URL) — a skipped test lets a ` +
        `release that ends every live ship.`,
    );
  }
  skip();
}

beforeAll(async () => {
  workers.push(...(await startWorkers()));
  const probe = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 1500 });
  try {
    await probe.connect();
    await probe.ping();
    redis = probe;
  } catch {
    probe.disconnect();
    console.warn(
      `\n⚠️  livestream-host-away-repin.redis.test.ts ${inCI ? "FAILING (CI is set)" : "SKIPPED"} — ` +
        `no Redis at ${url}. Set MSAB_TEST_REDIS_URL to run it.\n`,
    );
  }
});

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  stopWorkers();
  await redis?.quit();
});

let counter = 0;
/** Numbers, like every id Laravel hands out. Every key that names one is deleted. */
function freshIds() {
  const base = Date.now() * 100 + ++counter * 10;
  const ids = { roomId: String(base), hostId: base + 1, viewerId: base + 2 };
  cleanups.push(async () => {
    for (const id of Object.values(ids)) {
      let cursor = "0";
      do {
        const [next, keys] = await redis!.scan(cursor, "MATCH", `*${id}*`, "COUNT", 500);
        cursor = next;
        if (keys.length > 0) await redis!.del(...keys);
      } while (cursor !== "0");
    }
  });
  return ids;
}

/** Laravel's internal API: one Livestream Room, moved to `target` by a drain. */
function fakeLaravel(hostId: number, target: string) {
  const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname.replace("/api/v1/internal/", "");
    if (/^rooms\/\d+$/.test(path)) {
      return answer({ owner_id: hostId, max_seats: null, kind: "livestream" });
    }
    if (/^rooms\/\d+\/go-live\/\d+$/.test(path)) return answer({ allowed: true, code: null });
    if (path !== "instances/repin-rooms") return answer({ success: true });
    const { room_id: roomId } = JSON.parse(String(init.body)) as { room_id?: number };
    if (!roomId) return answer({ success: true, repinned: 0, unplaced: 0, remaining: 0, held: 1 });
    return answer({ success: true, room_id: roomId, target });
  });
}

/** A whole box on its own copy of the modules: config, drain state and claims are per process. */
async function startBox(id: string, adapterKey: string, awayTimeoutMs: number) {
  vi.resetModules();
  vi.stubEnv("MEDIASOUP_ANNOUNCED_IP", "127.0.0.1");
  const { config } = await import("@src/config/index.js");
  Object.assign(config, {
    INSTANCE_ID: id,
    AFFINITY_ENABLED: true,
    CASCADE_ENABLED: false,
    LIVESTREAM_VIDEO_ENABLED: true,
    LIVESTREAM_AWAY_TIMEOUT_MS: awayTimeoutMs,
    ROOM_STATUS_COALESCE_WINDOW_MS: 100,
  });
  const { initializeSocket } = await import("@src/socket/index.js");
  const { RoomRegistry } = await import("@src/domains/room/room-registry.js");
  const { logger } = await import("@src/infrastructure/logger.js");
  const drain = await import("@src/infrastructure/drain.js");

  const http = createServer();
  const durable = new Redis(url);
  const pub = new Redis(url);
  const sub = pub.duplicate();
  // Redis pub/sub is not scoped to a db: without its own key a dev server would join in.
  const io = new Server(http, {
    adapter: createAdapter(pub, sub, { key: adapterKey, requestsTimeout: 2_000 }),
  });
  const context = await initializeSocket(io, durable);
  context.roomRegistry = new RoomRegistry(durable, logger);
  context.roomManager.setRoomRegistry(context.roomRegistry);
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));

  cleanups.push(async () => {
    drain.resetDrain();
    context.autoCloseJob.stop();
    context.presenceService.stop();
    context.roomManager.stopOwnershipHeartbeat();
    context.roomManager.stopLivestreamRooms();
    context.laravelClient.stopPruner();
    await io.close();
    await context.statusCoalescer.stop();
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (const roomId of context.roomManager.listRoomIds()) {
      await context.roomManager.evictLocalRoom(roomId);
    }
    await Promise.allSettled([durable.quit(), pub.quit(), sub.quit()]);
  });
  return {
    id,
    context,
    drain,
    rooms: context.roomManager,
    closeRoom: vi.spyOn(context.roomManager, "closeRoom"),
    address: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
  };
}
type Box = Awaited<ReturnType<typeof startBox>>;

/** One phone. `events` is every Room event it got that matters here, in order. */
async function openApp(box: Box, userId: number) {
  const socket: ClientSocket = connectClient(box.address, {
    transports: ["websocket"],
    forceNew: true,
    reconnection: false,
    auth: { userId },
  });
  cleanups.push(() => socket.close());
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const event of ["video:newProducer", "room:hostAway", "room:hostBack", "room:closed"]) {
    socket.on(event, (data: Record<string, unknown>) => events.push({ event, data }));
  }
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  return { socket, events };
}
type App = Awaited<ReturnType<typeof openApp>>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (app: App, event: string, payload: unknown): Promise<any> =>
  app.socket.timeout(5_000).emitWithAck(event, payload);
const join = (app: App, roomId: string) => call(app, "room:join", { roomId });

async function sendPicture(app: App, roomId: string) {
  const transport = await call(app, "transport:create", { roomId, type: "producer" });
  const picture = await call(app, "video:produce", {
    roomId,
    transportId: transport.data.id,
    kind: "video",
    rtpParameters: vp8RtpParameters(),
  });
  expect(picture).toMatchObject({ success: true });
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const claimOf = (roomId: string) => redis!.get(`cascade:room:${roomId}:owner`);
const stateOf = async (roomId: string) =>
  JSON.parse((await redis!.get(`room:state:${roomId}`)) ?? "null") as {
    liveStartedAt?: number;
  } | null;

/** Box 1 serves a live with one Viewer; box 2 is where a drain moves it. */
async function liveOnBox1(windows: { box1: number; box2: number }) {
  const run = randomUUID();
  const ids = freshIds();
  fakeLaravel(ids.hostId, `i-2-${run}`);
  const box1 = await startBox(`i-1-${run}`, `msab-test-away-${run}`, windows.box1);
  const box2 = await startBox(`i-2-${run}`, `msab-test-away-${run}`, windows.box2);
  const host = await openApp(box1, ids.hostId);
  const viewer = await openApp(box1, ids.viewerId);
  expect(await join(host, ids.roomId)).toMatchObject({
    success: true,
    kind: "livestream",
    hostLive: false,
    hostAway: null,
  });
  expect(await stateOf(ids.roomId)).not.toHaveProperty("liveStartedAt");
  await box1.context.seatRepository.takeSeat(ids.roomId, String(ids.hostId), 0, 15);
  await sendPicture(host, ids.roomId);
  expect(await join(viewer, ids.roomId)).toMatchObject({ hostLive: true, hostAway: null });
  await vi.waitFor(async () =>
    expect(await stateOf(ids.roomId)).toHaveProperty("liveStartedAt", expect.any(Number)),
  );
  return { ...ids, box1, box2, host, viewer };
}

/** Ends once box 1 has given the Room up. */
async function drainBox1({ box1, roomId }: { box1: Box; roomId: string }) {
  box1.drain.startDrain(box1.context.roomManager, { timeoutMs: 30_000 });
  await vi.waitFor(async () => expect(await claimOf(roomId)).toBeNull(), {
    interval: 10,
    timeout: 8_000,
  });
}

describe("a release moves a live (two real servers, real Redis, real media)", () => {
  it("the new box starts a full window, the Host resumes, and nothing ends the live", async ({ skip }) => {
    requireRedis(skip);
    const w = await liveOnBox1({ box1: 1_500, box2: 120_000 });
    const { roomId, hostId, viewerId, box1, box2 } = w;
    const { liveStartedAt } = (await stateOf(roomId))!;

    await drainBox1(w);
    expect(box1.rooms.livestreamHostAway.statusOf(roomId)).toEqual({ hostLive: false, hostAway: null });
    const viewer = await openApp(box2, viewerId);
    const joinedAt = Date.now();
    const seen = await join(viewer, roomId);

    expect(seen).toMatchObject({ success: true, hostLive: true });
    expect(seen.hostAway.endsAt - seen.hostAway.since).toBe(120_000);
    expect(seen.hostAway.since).toBeGreaterThanOrEqual(joinedAt);

    const host = await openApp(box2, hostId);
    expect(await join(host, roomId)).toMatchObject({ success: true, hostLive: true, hostAway: seen.hostAway });
    await sendPicture(host, roomId);
    await vi.waitFor(() =>
      expect(viewer.events.map((e) => e.event)).toEqual(["video:newProducer", "room:hostBack"]),
    );
    expect(viewer.events[1]!.data).toEqual({ roomId });

    // Past the window that began on box 1 when the drain cut the Host.
    await wait(2_000);
    expect(box1.closeRoom).not.toHaveBeenCalled();
    expect(viewer.events).toHaveLength(2);
    expect(await claimOf(roomId)).toBe(box2.id);
    expect(box2.rooms.livestreamHostAway.statusOf(roomId)).toEqual({ hostLive: true, hostAway: null });
    expect((await stateOf(roomId))!.liveStartedAt).toBe(liveStartedAt);
  }, 30_000);

  it("a Host who never comes back still times out on the new box", async ({ skip }) => {
    requireRedis(skip);
    const w = await liveOnBox1({ box1: 120_000, box2: 1_000 });
    const { roomId, viewerId, box2 } = w;

    await drainBox1(w);
    const viewer = await openApp(box2, viewerId);
    await join(viewer, roomId);

    await vi.waitFor(() => expect(viewer.events).toHaveLength(1), { timeout: 5_000 });
    expect(viewer.events[0]).toMatchObject({
      event: "room:closed",
      data: { roomId, reason: "host_away_timeout" },
    });
    await vi.waitFor(async () =>
      expect([await claimOf(roomId), await stateOf(roomId)]).toEqual([null, null]),
    );
  }, 30_000);
});

describe("the away timeout on one box", () => {
  it("a Host whose connection dies: the Viewer hears it, then the live ends", async ({ skip }) => {
    requireRedis(skip);
    const { roomId, host, viewer } = await liveOnBox1({ box1: 1_000, box2: 1_000 });

    host.socket.close();

    await vi.waitFor(() => expect(viewer.events).toHaveLength(2), { timeout: 5_000 });
    expect(viewer.events).toMatchObject([
      { event: "room:hostAway", data: { roomId, since: expect.any(Number), endsAt: expect.any(Number) } },
      { event: "room:closed", data: { roomId, reason: "host_away_timeout" } },
    ]);
  }, 30_000);

  it("never touches a Room that another box owns by now", async ({ skip }) => {
    requireRedis(skip);
    const { roomId, box1, host } = await liveOnBox1({ box1: 1_000, box2: 1_000 });
    // Fills the cache of `isOwner`, which goes on saying yes for some seconds.
    expect(await box1.rooms.isOwner(roomId)).toBe(true);
    await redis!.set(`cascade:room:${roomId}:owner`, "i-rival");

    host.socket.close();
    await wait(2_500);

    expect(box1.rooms.livestreamHostAway.statusOf(roomId).hostAway).not.toBeNull();
    expect(box1.closeRoom).not.toHaveBeenCalled();
    expect(await claimOf(roomId)).toBe("i-rival");
    expect(await stateOf(roomId)).not.toBeNull();
    expect(await redis!.exists(`room:${roomId}:seats`)).toBe(1);
  }, 30_000);
});

describe("liveStartedAt in room:state", () => {
  it("keeps the first start and the other fields, with a fresh TTL", async ({ skip }) => {
    requireRedis(skip);
    const { roomId } = freshIds();
    const { RoomStateRepository } = await import("@src/domains/room/roomState.js");
    const repo = new RoomStateRepository(redis!);
    const state = {
      id: roomId,
      status: "ACTIVE" as const,
      participantCount: 3,
      seatCount: 1,
      mode: "interactive" as const,
      createdAt: 1_700_000_000_000,
      lastActivityAt: 1_700_000_000_000,
    };
    await repo.save(state);
    await redis!.expire(`room:state:${roomId}`, 60);

    expect(await repo.markLiveStarted(roomId, 1_700_000_005_000)).toBe(1_700_000_005_000);
    expect(await repo.markLiveStarted(roomId, 1_700_000_009_000)).toBe(1_700_000_005_000);

    expect(await repo.get(roomId)).toEqual({ ...state, liveStartedAt: 1_700_000_005_000 });
    expect(await redis!.ttl(`room:state:${roomId}`)).toBeGreaterThan(86_000);
  });

  it("does not bring back the state of a closed Room", async ({ skip }) => {
    requireRedis(skip);
    const { roomId } = freshIds();
    const { RoomStateRepository } = await import("@src/domains/room/roomState.js");

    expect(await new RoomStateRepository(redis!).markLiveStarted(roomId, 1)).toBeNull();

    expect(await redis!.exists(`room:state:${roomId}`)).toBe(0);
  });
});
