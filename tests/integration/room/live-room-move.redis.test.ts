// Real Redis at MSAB_TEST_REDIS_URL, else REDIS_HOST/REDIS_PORT db 15. When none answers:
// skipped LOUDLY, but FAILS when CI is set. Own ids per test, own keys deleted, never a flush.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type TestContext } from "vitest";
import { createAdapter } from "@socket.io/redis-adapter";
import { Redis } from "ioredis";
import { Server } from "socket.io";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
// Workers, clusters and the gift queue have no part in a move.
vi.mock("@src/infrastructure/worker.manager.js", () => ({
  WorkerManager: class {
    initialize = async () => {};
    setOnWorkerDied = () => {};
  },
}));
vi.mock("@src/domains/media/roomMediaCluster.js", () => ({
  RoomMediaCluster: class {
    kind = "audio";
    router = { rtpCapabilities: {} };
    audioObserver = null;
    initialize = async () => {};
    close = async () => {};
    getSourceProducers = () => [];
    getTransport = () => undefined;
    getProducer = () => undefined;
    openMicsOf = () => [];
    getResumedAudioProducerCount = () => 0;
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
const STATUS_WINDOW_MS = 100;

let redis: Redis | null = null;

/** Skip loudly locally; FAIL in CI. Call first in every test. */
function requireRedis(skip: TestContext["skip"]): void {
  if (redis) return;
  if (inCI) {
    throw new Error(
      `live-room-move.redis.test.ts: no Redis answered at ${url} and CI is set. CI must provide ` +
        `a Redis (services: redis:7-alpine + MSAB_TEST_REDIS_URL) — a skipped move test lets a ` +
        `release that cuts every live Room ship.`,
    );
  }
  skip();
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
      `\n⚠️  live-room-move.redis.test.ts ${inCI ? "FAILING (CI is set)" : "SKIPPED"} — no Redis at ${url}. ` +
        `Set MSAB_TEST_REDIS_URL to run it.\n`,
    );
  }
});

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
});
afterAll(async () => {
  await redis?.quit();
});

let counter = 0;
/** Numbers, like every id Laravel hands out. Every key that names one is deleted. */
function freshIds() {
  const base = Date.now() * 100 + ++counter * 10;
  const ids = { roomId: String(base), speakerId: base + 1, listenerId: base + 2 };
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

/** Laravel's internal API as far as a drain needs it. `log` is every call, in order. */
function fakeLaravel(target: string | null) {
  const pins = new Map<string, string>();
  const log: Array<{ call: string; from: string; roomId?: string; body: Record<string, unknown> }> = [];
  const answer = (body: unknown) =>
    ({ ok: true, status: 200, statusText: "OK", json: async () => body }) as Response;
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname.replace("/api/v1/internal/", "");
    const from = (init.headers as Record<string, string>)["X-Instance-ID"]!;
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const status = /^rooms\/(\d+)\/status$/.exec(path);
    if (status) {
      log.push({ call: "status", from, roomId: status[1]!, body });
      return answer({ success: true });
    }
    const roomId = body.room_id === undefined ? undefined : String(body.room_id);
    log.push({ call: path, from, ...(roomId && { roomId }), body });
    if (path === "instances/pin-room") pins.set(roomId!, from);
    if (path !== "instances/repin-rooms") return answer({ success: true });
    if (!roomId) return answer({ success: true, repinned: 0, unplaced: 0, remaining: 0, held: 1 });
    if (target) pins.set(roomId, target);
    return answer({ success: true, room_id: Number(roomId), target });
  });
  return { pins, log };
}

/** A whole box on its own copy of the modules: config, drain state and claims are per process. */
async function startBox(id: string, adapterKey: string) {
  vi.resetModules();
  const { config } = await import("@src/config/index.js");
  Object.assign(config, {
    INSTANCE_ID: id,
    AFFINITY_ENABLED: true,
    CASCADE_ENABLED: false,
    LIVESTREAM_VIDEO_ENABLED: false,
    ROOM_STATUS_COALESCE_WINDOW_MS: STATUS_WINDOW_MS,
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
    context.laravelClient.stopPruner();
    await io.close();
    await context.statusCoalescer.stop();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await Promise.allSettled([durable.quit(), pub.quit(), sub.quit()]);
  });
  return { id, context, drain, address: `http://127.0.0.1:${(http.address() as AddressInfo).port}` };
}
type Box = Awaited<ReturnType<typeof startBox>>;

/** The app's own connection options. */
async function openApp(box: Box, userId: number) {
  const client: ClientSocket = connectClient(box.address, {
    transports: ["websocket"],
    forceNew: true,
    reconnection: true,
    reconnectionAttempts: 10,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 30000,
    auth: { userId },
  });
  cleanups.push(() => client.close());
  await new Promise<void>((resolve) => client.once("connect", resolve));
  return client;
}

interface JoinAck {
  success: boolean;
  error?: string;
  seats?: Array<{ seatIndex: number; userId: number }>;
}
const join = (client: ClientSocket, roomId: string): Promise<JoinAck> =>
  client.timeout(5_000).emitWithAck("room:join", { roomId });

const reconnected = (client: ClientSocket) =>
  new Promise<void>((resolve) => client.io.once("reconnect", () => resolve()));
const disconnected = (client: ClientSocket) =>
  new Promise<string>((resolve) => client.once("disconnect", (reason) => resolve(reason)));

const claimOf = (roomId: string) => redis!.get(`cascade:room:${roomId}:owner`);
const seatOf = async (roomId: string, index: number) =>
  JSON.parse((await redis!.hget(`room:${roomId}:seats`, String(index))) ?? "null") as {
    userId: string;
    disconnectedAt?: number;
  } | null;

/** Two boxes; box 1 serves a Room with a speaker on Seat 3 and a listener. */
async function liveRoomOnBox1(target: "box 2" | "nowhere") {
  const run = randomUUID();
  const ids = freshIds();
  const laravel = fakeLaravel(target === "box 2" ? `i-2-${run}` : null);
  const box1 = await startBox(`i-1-${run}`, `msab-test-move-${run}`);
  const box2 = await startBox(`i-2-${run}`, `msab-test-move-${run}`);
  const speaker = await openApp(box1, ids.speakerId);
  const listener = await openApp(box1, ids.listenerId);
  expect(await join(speaker, ids.roomId)).toMatchObject({ success: true });
  expect(await join(listener, ids.roomId)).toMatchObject({ success: true });
  await box1.context.seatRepository.takeSeat(ids.roomId, String(ids.speakerId), 3, 15);
  await vi.waitFor(() => expect(laravel.pins.get(ids.roomId)).toBe(box1.id));
  expect(await claimOf(ids.roomId)).toBe(box1.id);
  return { ...ids, laravel, box1, box2, speaker, listener };
}

describe("a drain moves a live Room (two real servers, real Redis, real clients)", () => {
  it("the app follows, keeps its Seat, and the old box neither serves nor reports the Room", async ({ skip }) => {
    requireRedis(skip);
    const w = await liveRoomOnBox1("box 2");
    const { roomId, laravel, box1, box2, speaker, listener } = w;
    // Slower than every other step: the claim must still wait for the Seat.
    const { seatRepository } = box1.context;
    const reserveSeat = seatRepository.reserveSeat.bind(seatRepository);
    vi.spyOn(seatRepository, "reserveSeat").mockImplementation(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return reserveSeat(...args);
    });
    const cut = Promise.all([disconnected(speaker), disconnected(listener)]);
    const back = Promise.all([reconnected(speaker), reconnected(listener)]);
    const startedAt = Date.now();

    box1.drain.startDrain(box1.context.roomManager, { timeoutMs: 30_000 });

    expect(await cut).toEqual(["transport close", "transport close"]);
    await vi.waitFor(async () => expect(await claimOf(roomId)).toBeNull(), { interval: 10 });
    expect(await seatOf(roomId, 3)).toMatchObject({
      userId: String(w.speakerId),
      disconnectedAt: expect.any(Number),
    });
    expect(await redis!.get(`user:${w.speakerId}:room`)).toBeNull();

    // Without this event the app would never ask Laravel for the Room's new address.
    await back;
    // The transport is open; the socket itself connects one round trip later.
    await vi.waitFor(() => expect([speaker.connected, listener.connected]).toEqual([true, true]));
    expect(laravel.pins.get(roomId)).toBe(box2.id);

    expect(await join(speaker, roomId)).toEqual({ success: false, error: "room_handover" });
    expect(await claimOf(roomId)).toBeNull();

    const speakerThere = await openApp(box2, w.speakerId);
    const listenerThere = await openApp(box2, w.listenerId);
    expect(await join(speakerThere, roomId)).toMatchObject({
      success: true,
      seats: [{ seatIndex: 3, userId: w.speakerId }],
    });
    expect(await join(listenerThere, roomId)).toMatchObject({
      success: true,
      seats: [{ seatIndex: 3, userId: w.speakerId }],
    });
    expect((await seatOf(roomId, 3))!.disconnectedAt).toBeUndefined();
    expect(await claimOf(roomId)).toBe(box2.id);
    expect(await join(listener, roomId)).toEqual({ success: false, error: "room_handover" });

    // The drain poll runs every 5 s; by then every late status would have been sent.
    await vi.waitFor(() => expect(box1.drain.isDrained()).toBe(true), { timeout: 8_000 });
    expect(box1.drain.getDrainReport()).toMatchObject({
      outcome: "all_rooms_closed",
      roomsStillOpen: 0,
      liveMoves: { moved: 1, kept: 0, supported: true },
    });
    // Past the check for a Room nobody came back to, about 8 s after the cut.
    await new Promise((resolve) => setTimeout(resolve, startedAt + 10_000 - Date.now()));
    const repinAt = laravel.log.findIndex((c) => c.call === "instances/repin-rooms" && c.roomId);
    const later = laravel.log.slice(repinAt + 1).filter((c) => c.roomId === roomId);
    expect(laravel.log[repinAt]!.body).toEqual({ room_id: Number(roomId), limit: 1 });
    expect(later.length).toBeGreaterThan(0);
    expect(later.filter((c) => c.from === box1.id)).toEqual([]);
    expect(await claimOf(roomId)).toBe(box2.id);
    expect(laravel.pins.get(roomId)).toBe(box2.id);
  }, 30_000);

  it("a Room nobody comes back to is reported as ended once, and its state stays", async ({ skip }) => {
    requireRedis(skip);
    const { roomId, laravel, box1, speaker, listener } = await liveRoomOnBox1("box 2");
    for (const client of [speaker, listener]) client.once("disconnect", () => client.close());
    const lateStatuses = () => {
      const repinAt = laravel.log.findIndex((c) => c.call === "instances/repin-rooms" && c.roomId);
      return laravel.log.slice(repinAt + 1).filter((c) => c.call === "status" && c.roomId === roomId);
    };

    box1.drain.startDrain(box1.context.roomManager, { timeoutMs: 30_000 });
    await vi.waitFor(() => expect(box1.drain.isDrained()).toBe(true), { timeout: 8_000 });
    expect(lateStatuses()).toEqual([]);

    await vi.waitFor(() => expect(lateStatuses()).toHaveLength(1), { timeout: 8_000 });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(lateStatuses()).toEqual([
      {
        call: "status",
        from: box1.id,
        roomId,
        body: {
          is_live: false,
          participant_count: 0,
          ended_at: expect.any(String),
          hosting_region: null,
          hosting_ip: null,
          hosting_port: null,
        },
      },
    ]);
    expect(await seatOf(roomId, 3)).not.toBeNull();
    expect(await redis!.exists(`room:state:${roomId}`)).toBe(1);
  }, 30_000);

  it("with no healthy target, nobody notices the drain", async ({ skip }) => {
    requireRedis(skip);
    const { roomId, laravel, box1, speaker, listener } = await liveRoomOnBox1("nowhere");
    let cuts = 0;
    for (const client of [speaker, listener]) client.on("disconnect", () => cuts++);

    box1.drain.startDrain(box1.context.roomManager, { timeoutMs: 30_000 });
    await vi.waitFor(() =>
      expect(laravel.log.some((c) => c.call === "instances/repin-rooms" && c.roomId)).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(cuts).toBe(0);
    expect(await claimOf(roomId)).toBe(box1.id);
    expect(laravel.pins.get(roomId)).toBe(box1.id);
    expect(await join(listener, roomId)).toMatchObject({ success: true });
  }, 20_000);

  it("after an undrain the box can own a Room again that it had moved away", async ({ skip }) => {
    requireRedis(skip);
    const { roomId, box1, speaker, listener } = await liveRoomOnBox1("box 2");
    const back = Promise.all([reconnected(speaker), reconnected(listener)]);
    box1.drain.startDrain(box1.context.roomManager, { timeoutMs: 30_000 });
    await back;
    expect(await join(speaker, roomId)).toEqual({ success: false, error: "room_handover" });

    box1.drain.resetDrain();

    await vi.waitFor(async () =>
      expect(await join(speaker, roomId)).toMatchObject({
        success: true,
        seats: [{ seatIndex: 3 }],
      }),
    );
    expect(await claimOf(roomId)).toBe(box1.id);
  }, 20_000);
});

describe("why the move does not use socket.disconnect() (real client)", () => {
  it("the client then never fires `reconnect`, even when the app connects again", async ({ skip }) => {
    requireRedis(skip);
    const run = randomUUID();
    const { speakerId: userId } = freshIds();
    fakeLaravel(null);
    const box = await startBox(`i-1-${run}`, `msab-test-move-${run}`);
    const client = await openApp(box, userId);
    const onReconnect = vi.fn();
    client.io.on("reconnect", onReconnect);
    const cut = disconnected(client);

    box.context.io.sockets.sockets.get(client.id!)!.disconnect();
    expect(await cut).toBe("io server disconnect");
    const again = new Promise<void>((resolve) => client.once("connect", resolve));
    client.connect();
    await again;
    await new Promise((resolve) => setTimeout(resolve, 2_000));

    expect(onReconnect).not.toHaveBeenCalled();
  }, 20_000);
});
