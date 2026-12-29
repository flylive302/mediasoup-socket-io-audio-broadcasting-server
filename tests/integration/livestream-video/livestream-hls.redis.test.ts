// A whole server with the HLS tier on: real sockets, real mediasoup, real ffmpeg, real Redis.
// Only the object store is in memory. Skipped locally without Redis or ffmpeg; FAILS without
// Redis when CI is set.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type * as mediasoup from "mediasoup";
import { createAdapter } from "@socket.io/redis-adapter";
import { Redis } from "ioredis";
import { Server } from "socket.io";
import { io as connectClient } from "socket.io-client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startWorkers, stopWorkers } from "./harness.js";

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
/** `history`: every put and delete, and what the Viewer heard, in one order. */
const store = vi.hoisted(() => ({ files: new Map<string, Buffer>(), history: [] as string[] }));
vi.mock("@src/domains/broadcast/hls-uploader.js", () => ({
  R2HlsUploader: class {
    async put(prefix: string, name: string, body: Buffer) {
      store.files.set(`${prefix}/${name}`, body);
      if (body.includes("#EXT-X-ENDLIST")) store.history.push("ENDLIST");
      return true;
    }
    async removeFiles(prefix: string, names: string[]) {
      for (const name of names) store.files.delete(`${prefix}/${name}`);
    }
    async removePrefix(prefix: string) {
      store.history.push("removed");
      for (const key of [...store.files.keys()]) {
        if (key.startsWith(`${prefix}/`)) store.files.delete(key);
      }
    }
  },
}));

const url =
  process.env.MSAB_TEST_REDIS_URL ??
  `redis://${process.env.REDIS_HOST ?? "127.0.0.1"}:${process.env.REDIS_PORT ?? "6379"}/15`;
const inCI = Boolean(process.env.CI) && process.env.CI !== "false" && process.env.CI !== "0";

const encoders = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" }).stdout ?? "";
const hasFfmpeg = ["libx264", "libvpx", "libopus"].every((name) => encoders.includes(name));

let redis: Redis | null = null;
beforeAll(async () => {
  workers.push(...(await startWorkers()));
  const probe = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 1500 });
  try {
    await probe.connect();
    await probe.ping();
    redis = probe;
  } catch {
    probe.disconnect();
    console.warn(`\n⚠️  livestream-hls.redis.test.ts: no Redis at ${url}\n`);
  }
});

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
  store.files.clear();
  store.history.length = 0;
});
afterAll(async () => {
  stopWorkers();
  await redis?.quit();
});

/** Numbers, like every id Laravel hands out. Every key that names one is deleted. */
function freshIds() {
  const base = Date.now() * 100;
  const ids = { roomId: String(base), hostId: base + 1 };
  cleanups.push(async () => {
    const keys = await redis!.keys(`*${String(base).slice(0, -1)}*`);
    if (keys.length > 0) await redis!.del(...keys);
  });
  return ids;
}

async function startServer(hostId: number, viewerLimit: number) {
  const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  vi.stubGlobal("fetch", async (input: string) => {
    const path = new URL(input).pathname.replace("/api/v1/internal/", "");
    if (/^rooms\/\d+$/.test(path)) {
      return answer({ owner_id: hostId, max_seats: null, kind: "livestream" });
    }
    return answer({ success: true });
  });
  const { config } = await import("@src/config/index.js");
  Object.assign(config, {
    LIVESTREAM_VIDEO_ENABLED: true,
    LIVESTREAM_HLS_ENABLED: true,
    LIVESTREAM_WEBRTC_VIEWER_LIMIT: viewerLimit,
    HLS_PUBLIC_BASE_URL: "https://cdn.test",
    HLS_WORK_DIR: `/tmp/flylive-hls-test-${randomUUID()}`,
  });
  const { initializeSocket } = await import("@src/socket/index.js");
  const http = createServer();
  const durable = new Redis(url);
  const pub = new Redis(url);
  const sub = pub.duplicate();
  const io = new Server(http, { adapter: createAdapter(pub, sub, { key: `msab-test-hls-${randomUUID()}` }) });
  const context = await initializeSocket(io, durable);
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    context.autoCloseJob.stop();
    context.presenceService.stop();
    context.roomManager.stopOwnershipHeartbeat();
    context.roomManager.stopLivestreamRooms();
    context.laravelClient.stopPruner();
    await io.close();
    await context.livestreamHls.whenIdle();
    await context.statusCoalescer.stop();
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (const id of context.roomManager.listRoomIds()) await context.roomManager.evictLocalRoom(id);
    await rm(config.HLS_WORK_DIR, { recursive: true, force: true });
    await Promise.allSettled([durable.quit(), pub.quit(), sub.quit()]);
  });
  return { context, address: `http://127.0.0.1:${(http.address() as AddressInfo).port}` };
}
type Context = Awaited<ReturnType<typeof startServer>>["context"];

async function openApp(address: string, userId: number) {
  const socket = connectClient(address, {
    transports: ["websocket"],
    forceNew: true,
    reconnection: false,
    auth: { userId },
  });
  cleanups.push(() => socket.close());
  const urls: Array<string | null> = [];
  socket.on("room:playbackChanged", ({ playback }: { playback: { hlsUrl: string | null } }) => {
    urls.push(playback.hlsUrl);
    store.history.push(playback.hlsUrl ? "told URL" : "told null");
  });
  socket.on("room:closed", () => store.history.push("room closed"));
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  return {
    socket,
    urls,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    call: (event: string, payload: unknown): Promise<any> =>
      socket.timeout(5_000).emitWithAck(event, payload),
  };
}

/** The Host's picture and sound from an ffmpeg, which stands in for the phone's WebRTC leg. */
async function sendMedia({ roomManager }: Context, roomId: string, hostId: number) {
  const cluster = roomManager.getRoom(roomId)!;
  const router = cluster.router!;
  const ingest = () =>
    router.createPlainTransport({
      listenInfo: { protocol: "udp", ip: "127.0.0.1" },
      rtcpMux: false,
      comedia: true,
    });
  const [videoLeg, audioLeg] = [await ingest(), await ingest()];
  const pt = (mimeType: string) =>
    router.rtpCapabilities.codecs!.find((c) => c.mimeType === mimeType)!.preferredPayloadType!;
  const vp8 = pt("video/VP8");
  const opus = pt("audio/opus");
  const video = await videoLeg.produce({
    kind: "video",
    rtpParameters: {
      codecs: [
        {
          mimeType: "video/VP8",
          payloadType: vp8,
          clockRate: 90000,
          rtcpFeedback: [{ type: "nack", parameter: "pli" }],
        },
      ],
      encodings: [{ ssrc: 1111 }],
    },
    appData: { userId: hostId, livestreamVideo: true },
  });
  const audio = await audioLeg.produce({
    kind: "audio",
    rtpParameters: {
      codecs: [{ mimeType: "audio/opus", payloadType: opus, clockRate: 48000, channels: 2 }],
      encodings: [{ ssrc: 2222 }],
    },
    appData: { userId: hostId, source: "mic" },
  });
  const out = (leg: mediasoup.types.PlainTransport, payloadType: number, ssrc: number) => [
    "-payload_type", String(payloadType), "-ssrc", String(ssrc), "-f", "rtp",
    `rtp://127.0.0.1:${leg.tuple.localPort}?rtcpport=${leg.rtcpTuple!.localPort}&pkt_size=1200`,
  ];
  const sender = spawn("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-re",
    "-f", "lavfi", "-i", "testsrc2=size=540x960:rate=30",
    "-re", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-map", "0:v", "-c:v", "libvpx", "-threads", "2", "-deadline", "realtime", "-cpu-used", "8",
    "-b:v", "1200k", "-g", "30", ...out(videoLeg, vp8, 1111),
    "-map", "1:a", "-c:a", "libopus", "-b:a", "64k", "-ac", "2", ...out(audioLeg, opus, 2222),
  ], { stdio: "ignore" });
  cleanups.push(() => sender.kill("SIGKILL"));
  await cluster.registerProducer(audio);
  await cluster.registerVideoProducer(video, hostId);
  roomManager.livestreamHostAway.pictureStarted(roomId);
  return { video, audio };
}

const runningPackagers = () =>
  spawnSync("pgrep", ["-fc", "flylive-hls-test.*input\\.sdp"], { encoding: "utf8" }).stdout.trim();

describe("the HLS tier of a whole server", () => {
  it("Viewer N+1 watches a real ladder; away, back and end reach them before the files go", { timeout: 90_000 }, async ({ skip }) => {
    if (!redis && inCI) throw new Error("CI must provide a Redis (MSAB_TEST_REDIS_URL)");
    if (!redis || !hasFfmpeg) return skip();
    const { roomId, hostId } = freshIds();
    const { context, address } = await startServer(hostId, 1);
    const host = await openApp(address, hostId);
    const first = await openApp(address, hostId + 1);
    const second = await openApp(address, hostId + 2);
    const join = (app: typeof host) => app.call("room:join", { roomId });

    expect((await join(host)).playback).toEqual({ tier: "webrtc", hlsUrl: null });
    const media = await sendMedia(context, roomId, hostId);
    expect((await join(first)).playback).toEqual({ tier: "webrtc", hlsUrl: null });
    await new Promise((r) => setTimeout(r, 1_500));
    // At the limit nothing runs.
    expect(runningPackagers()).toBe("0");

    expect((await join(second)).playback).toEqual({ tier: "hls", hlsUrl: null });
    await vi.waitFor(() => expect(second.urls).toHaveLength(1), { timeout: 20_000, interval: 100 });
    expect(runningPackagers()).toBe("1");
    const master = second.urls[0]!;
    expect(master).toMatch(new RegExp(`^https://cdn\\.test/live/${roomId}/[0-9a-f]+/master\\.m3u8$`));

    const read = (suffix: string) =>
      store.files.get(master.replace("https://cdn.test/", "").replace("master.m3u8", suffix))!.toString();
    const masterText = read("master.m3u8");
    expect(masterText).toMatch(/RESOLUTION=480x854.*\n480p\/live\.m3u8/);
    expect(masterText).toMatch(/RESOLUTION=360x640.*\n360p\/live\.m3u8/);
    expect(masterText).toMatch(/\naudio\/live\.m3u8/);
    for (const variant of ["480p", "360p", "audio"]) {
      expect(read(`${variant}/live.m3u8`)).toContain("#EXT-X-PROGRAM-DATE-TIME:");
      expect(read(`${variant}/live.m3u8`)).not.toContain("#EXT-X-ENDLIST");
    }
    const third = await openApp(address, hostId + 3);
    expect((await join(third)).playback).toEqual({ tier: "hls", hlsUrl: master });

    // Away.
    store.history.length = 0;
    await media.video.pause();
    context.roomManager.livestreamHostAway.checkLost(roomId);
    await context.livestreamHls.whenIdle();
    await vi.waitFor(() => expect(second.urls.at(-1)).toBeNull());
    expect(store.files.size).toBe(0);
    expect(runningPackagers()).toBe("0");

    // Back.
    await media.video.resume();
    context.roomManager.livestreamHostAway.checkBack(roomId);
    await vi.waitFor(() => expect(second.urls.at(-1)).toMatch(/master/), { timeout: 20_000, interval: 100 });
    expect(second.urls.at(-1)).not.toBe(master);

    // The Host mutes for good: silence instead of sound, and the stream goes on.
    await media.audio.pause();
    await vi.waitFor(() => expect(second.urls).toHaveLength(5), { timeout: 20_000, interval: 100 });
    expect(second.urls.at(-1)).toMatch(/master/);

    // End.
    store.history.length = 0;
    await context.roomManager.closeRoom(roomId, "livestream_ended");
    await context.livestreamHls.whenIdle();
    await vi.waitFor(() => expect(store.history).toContain("room closed"));
    expect(store.history.filter((h) => h === "ENDLIST")).toHaveLength(3);
    expect(store.history.indexOf("removed")).toBeGreaterThan(store.history.lastIndexOf("ENDLIST"));
    expect(second.urls.at(-1)).toBeNull();
    expect(store.history.indexOf("told null")).toBeLessThan(store.history.indexOf("room closed"));
    expect(store.files.size).toBe(0);
    expect(runningPackagers()).toBe("0");
    expect(first.urls).toEqual([]);
    expect(host.urls).toEqual([]);
  });

  it("a Viewer who drops off the socket leaves the tier; the shutdown leaves nothing behind", { timeout: 60_000 }, async ({ skip }) => {
    if (!redis && inCI) throw new Error("CI must provide a Redis (MSAB_TEST_REDIS_URL)");
    if (!redis || !hasFfmpeg) return skip();
    const { roomId, hostId } = freshIds();
    const { context, address } = await startServer(hostId, 1);
    const apps = [];
    for (let i = 0; i < 4; i++) {
      const app = await openApp(address, hostId + i);
      expect((await app.call("room:join", { roomId })).success).toBe(true);
      apps.push(app);
    }
    expect(context.livestreamHls.viewerCount(roomId)).toBe(2);
    apps[3]!.socket.close();
    await vi.waitFor(() => expect(context.livestreamHls.viewerCount(roomId)).toBe(1));
    await apps[1]!.call("room:leave", { roomId });
    // The WebRTC place is free again.
    const next = await openApp(address, hostId + 5);
    expect((await next.call("room:join", { roomId })).playback.tier).toBe("webrtc");

    await sendMedia(context, roomId, hostId);
    await vi.waitFor(() => expect(store.files.size).toBeGreaterThan(5), { timeout: 20_000, interval: 100 });
    context.roomManager.stopLivestreamRooms();
    await context.livestreamHls.whenIdle();
    expect(store.files.size).toBe(0);
    expect(runningPackagers()).toBe("0");
  });
});
