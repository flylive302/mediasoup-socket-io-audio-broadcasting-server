import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

const config = vi.hoisted(() => ({
  LIVESTREAM_HLS_ENABLED: false,
  HLS_R2_ENDPOINT: "https://r2.test",
  HLS_R2_ACCESS_KEY_ID: "k",
  HLS_R2_SECRET_ACCESS_KEY: "s",
  HLS_R2_BUCKET: "b",
  HLS_PUBLIC_BASE_URL: "https://cdn.test",
  HLS_WORK_DIR: "/tmp/never-written",
  HLS_FFMPEG_PATH: "ffmpeg",
  INSTANCE_ID: "self",
  LIVESTREAM_HLS_LOCK_RECHECK_MS: 30_000,
}));
vi.mock("@src/config/index.js", () => ({ config }));
const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("@src/infrastructure/logger.js", () => ({ logger }));
const packagers = vi.hoisted(() => [] as { roomId: string; prefix: string }[]);
vi.mock("@src/domains/livestream-video/hls/livestream-packager.js", () => ({
  LivestreamPackager: class {
    constructor(opts: { roomId: string; prefix: string }) {
      packagers.push(opts);
    }
    start = async () => {};
    stop = async () => {};
  },
}));

import {
  createLivestreamHls,
  listenForPrivateChanges,
} from "@src/domains/livestream-video/hls/index.js";
import { RoomManager } from "@src/domains/room/roomManager.js";

/** A live Host, seen through the Room manager, and one Viewer asked onto the tier. */
async function addViewerWithFlag(
  enabled: boolean,
  readState: () => Promise<unknown> = async () => ({ isPrivate: false }),
) {
  config.LIVESTREAM_HLS_ENABLED = enabled;
  packagers.length = 0;
  const roomManager = {
    getRoom: () => ({
      getVideoProducerOf: () => ({ id: "v", paused: false }),
      getSourceProducers: () => [],
    }),
    livestreamHostOf: () => "9",
    state: { get: readState },
    livestreamHostAway: { statusOf: () => ({ hostLive: true, hostAway: null }) },
  };
  const hls = createLivestreamHls({} as never, roomManager as never, {} as never);
  hls.addViewer("7", "s1");
  await hls.whenIdle();
  const result = { enabled: hls.enabled, tier: hls.playbackOf("7", "s1").tier, packagers: [...packagers] };
  hls.stopAll();
  return result;
}

describe("LIVESTREAM_HLS_ENABLED is the one switch of the tier", () => {
  it("off: even a Viewer pushed onto the tier starts nothing", async () => {
    expect(await addViewerWithFlag(false)).toEqual({ enabled: false, tier: "webrtc", packagers: [] });
  });

  it("on: the same call starts a packager, below the tier's own key prefix", async () => {
    const { enabled, tier, packagers: made } = await addViewerWithFlag(true);

    expect([enabled, tier]).toEqual([true, "hls"]);
    expect(made).toHaveLength(1);
    expect(made[0]!.prefix).toMatch(/^live\/7\/[0-9a-f]{12}$/);
  });
});

describe("the stored state of the Room decides whether a packager may start", () => {
  it.each<[string, () => Promise<unknown>, number]>([
    ["public", async () => ({ isPrivate: false }), 1],
    ["no word about a lock: public, as for a join", async () => ({}), 1],
    ["private", async () => ({ isPrivate: true }), 0],
    ["no state at all", async () => null, 0],
    ["Redis does not answer", async () => Promise.reject(new Error("redis down")), 0],
  ])("%s", async (_name, readState, started) => {
    expect((await addViewerWithFlag(true, readState)).packagers).toHaveLength(started);
  });
});

describe("a lock or unlock told by another box", () => {
  function listening() {
    const io = new EventEmitter();
    const onRoomPrivateChanged = vi.fn();
    listenForPrivateChanges(io as never, { onRoomPrivateChanged } as never);
    logger.warn.mockClear();
    return { io, onRoomPrivateChanged };
  }

  it("is handed to the Room manager", () => {
    const { io, onRoomPrivateChanged } = listening();
    io.emit("room:privateChanged", { roomId: "7", isPrivate: true, versionMs: 100 });

    expect(onRoomPrivateChanged.mock.calls).toEqual([
      [{ roomId: "7", isPrivate: true, versionMs: 100 }],
    ]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    [undefined],
    [null],
    ["7"],
    [{ roomId: 7, isPrivate: true }],
    [{ roomId: "", isPrivate: true }],
    [{ roomId: "7" }],
    [{ roomId: "7", isPrivate: "false" }],
    [{ roomId: "7", isPrivate: false, versionMs: "100" }],
  ])("a bad payload (%o) is logged and dropped", (payload) => {
    const { io, onRoomPrivateChanged } = listening();
    io.emit("room:privateChanged", payload);

    expect(onRoomPrivateChanged).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

function roomsWithHls() {
  config.LIVESTREAM_HLS_ENABLED = true;
  const io = { to: () => ({ emit: vi.fn() }) };
  const status = { flushNow: async () => {}, forget: vi.fn() };
  const redis = { del: async () => 1 };
  const rooms = new RoomManager(
    { setOnWorkerDied: vi.fn() } as never,
    redis as never,
    io as never,
    {} as never,
    status as never,
  );
  const hls = createLivestreamHls(io as never, rooms, {} as never);
  rooms.setLivestreamHls(hls);
  return { rooms, hls };
}

describe("a lock of a Room on this box", () => {
  it.each([
    ["livestream", 1],
    ["audio", 0],
  ])("%s: the HLS tier is told %i times", (kind, times) => {
    const { rooms, hls } = roomsWithHls();
    const told = vi.spyOn(hls, "onPrivateChanged");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (rooms as any).rooms.set("7", { kind });

    rooms.onRoomPrivateChanged({ roomId: "7", isPrivate: true, versionMs: 100 });

    expect(told).toHaveBeenCalledTimes(times);
    hls.stopAll();
  });
});

describe("a Room that closes", () => {
  it("a lock heard while it closes does not stay for its next live on this box", async () => {
    const { rooms, hls } = roomsWithHls();
    const heardWhileClosing = vi.fn(async () => {
      rooms.onRoomPrivateChanged({ roomId: "7", isPrivate: true, versionMs: 100 });
      expect(hls.isPrivate("7")).toBe(true);
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (rooms as any).rooms.set("7", { kind: "livestream", close: heardWhileClosing });

    await rooms.closeRoom("7", "livestream_ended");

    expect(heardWhileClosing).toHaveBeenCalledTimes(1);
    expect(hls.isPrivate("7")).toBe(false);
  });
});

describe("a Room held private is compared with its stored state", () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    ["set by a newer event: released", { isPrivate: false, privateVersionMs: 200 }, false],
    ["set by an older event: kept", { isPrivate: false, privateVersionMs: 50 }, true],
    ["set by a lookup, which has no time: kept", { isPrivate: false }, true],
    ["no state at all: kept", null, true],
  ])("%s", async (_name, stored, stillPrivate) => {
    vi.useFakeTimers();
    config.LIVESTREAM_HLS_ENABLED = true;
    const get = vi.fn(async () => stored);
    const hls = createLivestreamHls({} as never, { state: { get } } as never, {} as never);
    hls.onPrivateChanged("7", true, 100);
    await vi.advanceTimersByTimeAsync(config.LIVESTREAM_HLS_LOCK_RECHECK_MS);

    expect(get.mock.calls).toEqual([["7"]]);
    expect(hls.isPrivate("7")).toBe(stillPrivate);
    hls.stopAll();
  });

  it("tier off: no timer and no Redis read", async () => {
    vi.useFakeTimers();
    config.LIVESTREAM_HLS_ENABLED = false;
    const get = vi.fn(async () => null);
    const hls = createLivestreamHls({} as never, { state: { get } } as never, {} as never);
    hls.addViewer("7", "s1");
    hls.onPrivateChanged("7", true, 100);
    await vi.advanceTimersByTimeAsync(config.LIVESTREAM_HLS_LOCK_RECHECK_MS * 5);

    expect(vi.getTimerCount()).toBe(0);
    expect(get).toHaveBeenCalledTimes(0);
  });
});
