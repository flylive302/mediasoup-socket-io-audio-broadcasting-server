import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LAST_VIEWER_GRACE_MS,
  LivestreamHlsController,
  type HostInputs,
  type LivestreamHlsDeps,
} from "@src/domains/livestream-video/hls/livestream-hls-controller.js";
import {
  storedPrivateReader,
  type StoredLock,
} from "@src/domains/livestream-video/hls/stored-lock.js";

const ROOM = "7";
const LIVE: HostInputs = { videoProducerId: "v1", audioProducerId: "a1" };

const logger = { debug() {}, info() {}, warn() {}, error() {} } as unknown as LivestreamHlsDeps["logger"];

interface Run {
  inputs: HostInputs;
  url: string;
  onLive(): void;
  onFailed(reason: string): void;
}

/** `log` holds, in order, every start, stop and send. */
function setup(
  opts: {
    enabled?: boolean;
    start?: () => Promise<void>;
    isStoredPrivate?: LivestreamHlsDeps["isStoredPrivate"];
  } = {},
) {
  const log: string[] = [];
  const runs: Run[] = [];
  const host: { inputs: HostInputs | null } = { inputs: LIVE };
  const createPackager = vi.fn<LivestreamHlsDeps["createPackager"]>((_roomId, inputs, events) => {
    const n = runs.length + 1;
    runs.push({ inputs, url: `url-${n}`, ...events });
    return {
      url: `url-${n}`,
      packager: {
        start: async () => {
          log.push(`start ${n}`);
          await opts.start?.();
        },
        stop: async () => void log.push(`stop ${n}`),
      },
    };
  });
  const hls = new LivestreamHlsController({
    enabled: opts.enabled ?? true,
    hostInputs: () => host.inputs,
    isStoredPrivate: opts.isStoredPrivate ?? (async () => false),
    createPackager,
    emit: (ids, _event, { roomId, playback }) => {
      expect(roomId).toBe(ROOM);
      expect(playback.tier).toBe("hls");
      log.push(`tell ${ids.join("+")} ${playback.hlsUrl}`);
    },
    logger,
  });
  return { hls, log, runs, host, createPackager };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

async function liveRoom(opts?: Parameters<typeof setup>[0]) {
  const world = setup(opts);
  world.hls.addViewer(ROOM, "s1");
  await settle();
  world.runs[0]!.onLive();
  world.log.length = 0;
  return world;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("the packager follows the HLS audience", () => {
  it("off: no packager, no timer, no read, everyone on WebRTC, whatever is called", async () => {
    const isStoredPrivate = vi.fn(async () => true);
    const { hls, createPackager, log } = setup({ enabled: false, isStoredPrivate });

    hls.addViewer(ROOM, "s1");
    hls.onHostChanged(ROOM);
    hls.onPrivateChanged(ROOM, true);
    expect(vi.getTimerCount()).toBe(0);
    hls.removeViewer(ROOM, "s1");
    await vi.advanceTimersByTimeAsync(120_000);

    expect(createPackager).not.toHaveBeenCalled();
    expect(isStoredPrivate).toHaveBeenCalledTimes(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(log).toEqual([]);
    expect(hls.playbackOf(ROOM, "s1")).toEqual({ tier: "webrtc", hlsUrl: null });
    expect(hls.isPublishing(ROOM)).toBe(false);
    expect(hls.isPrivate(ROOM)).toBe(false);
  });

  it("the first Viewer starts one; the URL is told when it plays, later Viewers read it at once", async () => {
    const { hls, log, runs } = setup();

    hls.addViewer(ROOM, "s1");
    hls.addViewer(ROOM, "s2");
    await settle();
    expect(log).toEqual(["start 1"]);
    expect(hls.playbackOf(ROOM, "s1")).toEqual({ tier: "hls", hlsUrl: null });

    runs[0]!.onLive();
    expect(log).toEqual(["start 1", "tell s1+s2 url-1"]);
    hls.addViewer(ROOM, "s3");
    await settle();
    expect(hls.playbackOf(ROOM, "s3")).toEqual({ tier: "hls", hlsUrl: "url-1" });
    expect(log).toHaveLength(2);
  });

  it("the last Viewer leaves: it runs on for the grace, then stops, and nothing is left", async () => {
    const { hls, log } = await liveRoom();

    hls.removeViewer(ROOM, "s1");
    await vi.advanceTimersByTimeAsync(LAST_VIEWER_GRACE_MS - 1);
    expect(log).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(log).toEqual(["stop 1"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a Viewer within the grace keeps the same stream", async () => {
    const { hls, log } = await liveRoom();

    hls.removeViewer(ROOM, "s1");
    await vi.advanceTimersByTimeAsync(LAST_VIEWER_GRACE_MS / 2);
    hls.addViewer(ROOM, "s2");
    await vi.advanceTimersByTimeAsync(LAST_VIEWER_GRACE_MS * 2);

    expect(log).toEqual([]);
    expect(hls.playbackOf(ROOM, "s2").hlsUrl).toBe("url-1");
  });

  it("a socket that was never an HLS Viewer changes nothing", async () => {
    const { hls, log } = await liveRoom();

    hls.removeViewer(ROOM, "webrtc-socket");
    hls.removeViewer("another-room", "s1");
    await vi.advanceTimersByTimeAsync(LAST_VIEWER_GRACE_MS * 2);

    expect(log).toEqual([]);
  });
});

describe("the picture stops: Viewers are told first", () => {
  it.each([
    ["the Host goes away", (w: Awaited<ReturnType<typeof liveRoom>>) => {
      w.host.inputs = null;
      w.hls.onHostChanged(ROOM);
    }],
    ["the Room closes", (w: Awaited<ReturnType<typeof liveRoom>>) => w.hls.onRoomClosed(ROOM)],
    ["the server stops", (w: Awaited<ReturnType<typeof liveRoom>>) => w.hls.stopAll()],
    ["the Room is locked", (w: Awaited<ReturnType<typeof liveRoom>>) => w.hls.onPrivateChanged(ROOM, true)],
  ])("%s", async (_name, stop) => {
    const world = await liveRoom();

    stop(world);
    // In the same tick, before any work.
    expect(world.log).toEqual(["tell s1 null"]);
    expect(world.hls.isPublishing(ROOM)).toBe(false);

    await world.hls.whenIdle();
    expect(world.log).toEqual(["tell s1 null", "stop 1"]);
  });

  it("the Host comes back: a new packager and a new URL", async () => {
    const { hls, host, log, runs } = await liveRoom();
    host.inputs = null;
    hls.onHostChanged(ROOM);
    await settle();
    log.length = 0;

    host.inputs = { videoProducerId: "v2", audioProducerId: "a2" };
    hls.onHostChanged(ROOM);
    await settle();
    runs[1]!.onLive();

    expect(log).toEqual(["start 2", "tell s1 url-2"]);
  });

  it("unlocked again: the stream comes back", async () => {
    const { hls, log } = await liveRoom();
    hls.onPrivateChanged(ROOM, true);
    await settle();
    hls.onPrivateChanged(ROOM, false);
    await settle();

    expect(log).toEqual(["tell s1 null", "stop 1", "start 2"]);
  });

  it("the Room closes while the packager starts: it is stopped after, and never announced", async () => {
    let started = () => {};
    const { hls, log, runs } = setup({ start: () => new Promise((r) => (started = r)) });
    hls.addViewer(ROOM, "s1");
    await settle();

    hls.onRoomClosed(ROOM);
    runs[0]!.onLive();
    started();
    await hls.whenIdle(ROOM);

    expect(log).toEqual(["start 1", "stop 1"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("after stopAll nobody is added", async () => {
    const { hls, createPackager } = setup();
    hls.stopAll();
    hls.addViewer(ROOM, "s1");
    await settle();

    expect(createPackager).not.toHaveBeenCalled();
    expect(hls.enabled).toBe(false);
  });
});

describe("the stored flag is read before every start: a lock message can be lost", () => {
  const CHECKS_MS = 10_000;

  it("stored as private: nothing starts, and the Room counts as private from then on", async () => {
    const isStoredPrivate = vi.fn(async () => true);
    const { hls, createPackager } = setup({ isStoredPrivate });
    expect(hls.isPrivate(ROOM)).toBe(false);

    hls.addViewer(ROOM, "s1");
    await vi.advanceTimersByTimeAsync(CHECKS_MS);

    expect(isStoredPrivate).toHaveBeenCalledWith(ROOM, null);
    expect(createPackager).not.toHaveBeenCalled();
    expect(hls.isPrivate(ROOM)).toBe(true);
  });

  it("a restart asks again: locked meanwhile, the stream does not come back", async () => {
    let stored = false;
    const { hls, host, log } = await liveRoom({ isStoredPrivate: async () => stored });
    host.inputs = null;
    hls.onHostChanged(ROOM);
    stored = true;
    host.inputs = LIVE;
    hls.onHostChanged(ROOM);
    await vi.advanceTimersByTimeAsync(CHECKS_MS);

    expect(log).toEqual(["tell s1 null", "stop 1"]);
  });

  it("a failed read starts nothing, is tried again every 2 s, and heals", async () => {
    const isStoredPrivate = vi.fn(async (): Promise<boolean> => {
      throw new Error("redis down");
    });
    const { hls, log } = setup({ isStoredPrivate });

    hls.addViewer(ROOM, "s1");
    await vi.advanceTimersByTimeAsync(CHECKS_MS);
    expect(log).toEqual([]);
    expect(isStoredPrivate).toHaveBeenCalledTimes(6);
    expect(hls.isPrivate(ROOM)).toBe(false);

    isStoredPrivate.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(CHECKS_MS);
    expect(log).toEqual(["start 1"]);
  });

  it("failed reads do not make a later crash of the packager wait longer", async () => {
    let redisIsDown = true;
    const { hls, log, runs } = setup({
      isStoredPrivate: async () => {
        if (redisIsDown) throw new Error("redis down");
        return false;
      },
    });
    hls.addViewer(ROOM, "s1");
    await vi.advanceTimersByTimeAsync(20_000);
    redisIsDown = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(log).toEqual(["start 1"]);

    runs[0]!.onFailed("ffmpeg exited");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(log).toEqual(["start 1", "stop 1", "start 2"]);
  });

  it("an unlock heard during the read wins over the old value it returns", async () => {
    const answers: Array<(isPrivate: boolean) => void> = [];
    const { hls, log } = setup({ isStoredPrivate: () => new Promise((r) => answers.push(r)) });
    hls.addViewer(ROOM, "s1");
    await settle();

    hls.onPrivateChanged(ROOM, false);
    answers[0]!(true);
    await settle();
    expect(hls.isPrivate(ROOM)).toBe(false);
    answers[1]!(false);
    await settle();

    expect(log).toEqual(["start 1"]);
  });

  it.each([
    ["the Host left", (w: ReturnType<typeof setup>) => void (w.host.inputs = null)],
    ["the Room was locked", (w: ReturnType<typeof setup>) => w.hls.onPrivateChanged(ROOM, true)],
    ["the server stops", (w: ReturnType<typeof setup>) => w.hls.stopAll()],
  ])("%s during the read: nothing starts", async (_name, change) => {
    let answer = (_isPrivate: boolean) => {};
    const world = setup({ isStoredPrivate: () => new Promise((r) => (answer = r)) });
    world.hls.addViewer(ROOM, "s1");
    await settle();

    change(world);
    answer(false);
    await settle();

    expect(world.createPackager).not.toHaveBeenCalled();
  });

  it("the Room closes during the read: its next live here does not start out private", async () => {
    let answer = (_isPrivate: boolean) => {};
    const { hls } = setup({ isStoredPrivate: () => new Promise((r) => (answer = r)) });
    hls.addViewer(ROOM, "s1");
    await settle();

    hls.onRoomClosed(ROOM);
    answer(true);
    await hls.whenIdle();

    expect(hls.isPrivate(ROOM)).toBe(false);
  });
});

describe("the stored flag is compared on a timer: a lock message can be lost", () => {
  /** The default of LIVESTREAM_HLS_LOCK_RECHECK_MS. */
  const PERIOD_MS = 30_000;

  function storage(initial: StoredLock) {
    const store: { lock: StoredLock; down: boolean } = { lock: initial, down: false };
    const read = vi.fn(async () => {
      if (store.down) throw new Error("redis down");
      return store.lock;
    });
    return { store, read, isStoredPrivate: storedPrivateReader(read) };
  }
  const flag = (isPrivate: boolean, versionMs: number | null): StoredLock => ({ isPrivate, versionMs });

  it("the lock was not heard: Viewers are told, then the packager stops, within one period", async () => {
    const { store, isStoredPrivate } = storage(flag(false, null));
    const { hls, log } = await liveRoom({ isStoredPrivate });

    store.lock = flag(true, 100);
    await vi.advanceTimersByTimeAsync(PERIOD_MS);

    expect(log).toEqual(["tell s1 null", "stop 1"]);
    expect(hls.isPrivate(ROOM)).toBe(true);

    store.lock = flag(false, 200);
    await vi.advanceTimersByTimeAsync(PERIOD_MS);
    expect(log.slice(2)).toEqual(["start 2"]);
  });

  it("the unlock was not heard: the Room is released within one period", async () => {
    const { store, isStoredPrivate } = storage(flag(false, null));
    const { hls, log } = await liveRoom({ isStoredPrivate });
    hls.onPrivateChanged(ROOM, true, 100);
    store.lock = flag(false, 200);

    await vi.advanceTimersByTimeAsync(PERIOD_MS);

    expect(hls.isPrivate(ROOM)).toBe(false);
    expect(log).toEqual(["tell s1 null", "stop 1", "start 2"]);
  });

  it("a private Room without one HLS Viewer is released too, and then nothing runs on", async () => {
    const { read, isStoredPrivate } = storage(flag(false, 200));
    const { hls } = setup({ isStoredPrivate });
    hls.onPrivateChanged(ROOM, true, 100);

    await vi.advanceTimersByTimeAsync(PERIOD_MS);

    expect(hls.isPrivate(ROOM)).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["an older time", flag(false, 50)],
    ["no time", flag(false, null)],
  ])("the lock was heard but not stored, the stored public has %s: stays private", async (_name, stale) => {
    const { hls, log } = await liveRoom({ isStoredPrivate: storage(stale).isStoredPrivate });
    hls.onPrivateChanged(ROOM, true, 100);

    await vi.advanceTimersByTimeAsync(PERIOD_MS * 20);

    expect(hls.isPrivate(ROOM)).toBe(true);
    expect(log).toEqual(["tell s1 null", "stop 1"]);
  });

  it.each([
    ["the same time", 100, 100],
    ["no time on the lock", null, 100],
  ])("%s proves nothing: released only two periods after the lock", async (_name, heard, stored) => {
    const { hls } = await liveRoom({ isStoredPrivate: storage(flag(false, stored)).isStoredPrivate });
    hls.onPrivateChanged(ROOM, true, heard);

    await vi.advanceTimersByTimeAsync(PERIOD_MS * 2 - 1);
    expect(hls.isPrivate(ROOM)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(hls.isPrivate(ROOM)).toBe(false);
  });

  it("a failed read changes nothing, and starts the two periods anew", async () => {
    const { store, isStoredPrivate } = storage(flag(false, 100));
    const { hls, log } = await liveRoom({ isStoredPrivate });
    store.down = true;
    await vi.advanceTimersByTimeAsync(PERIOD_MS * 3);
    expect(log).toEqual([]);

    hls.onPrivateChanged(ROOM, true, 100);
    await vi.advanceTimersByTimeAsync(PERIOD_MS * 3);
    store.down = false;
    await vi.advanceTimersByTimeAsync(PERIOD_MS * 2 - 1);
    expect(hls.isPrivate(ROOM)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(hls.isPrivate(ROOM)).toBe(false);
  });

  it.each([
    ["a lock", true, ["tell s1 null", "stop 1"]],
    ["an unlock", false, []],
  ])("%s heard during the read wins over the older value it returns", async (_name, heard, expected) => {
    const answers: Array<(isPrivate: boolean) => void> = [];
    let isStoredPrivate = async () => false;
    const { hls, log } = await liveRoom({ isStoredPrivate: () => isStoredPrivate() });
    isStoredPrivate = () => new Promise((r) => answers.push(r));
    await vi.advanceTimersByTimeAsync(PERIOD_MS);
    expect(answers).toHaveLength(1);

    hls.onPrivateChanged(ROOM, heard, 100);
    answers[0]!(!heard);
    await settle();

    expect(hls.isPrivate(ROOM)).toBe(heard);
    expect(log).toEqual(expected);
  });

  it("an unlock that arrives after a newer lock does not open the Room", async () => {
    const { hls } = setup();
    hls.onPrivateChanged(ROOM, true, 200);
    hls.onPrivateChanged(ROOM, false, 100);

    expect(hls.isPrivate(ROOM)).toBe(true);
  });

  it("reads nothing while no packager runs and the Room is not private", async () => {
    const { read, isStoredPrivate } = storage(flag(false, null));
    const { hls, host } = setup({ isStoredPrivate });
    host.inputs = null;
    hls.addViewer(ROOM, "s1");
    await vi.advanceTimersByTimeAsync(PERIOD_MS * 3);

    expect(read).toHaveBeenCalledTimes(0);
  });

  it.each([
    ["the Room closes", (hls: LivestreamHlsController) => hls.onRoomClosed(ROOM)],
    ["the server stops", (hls: LivestreamHlsController) => hls.stopAll()],
  ])("%s: a Room held private leaves no timer", async (_name, end) => {
    const { hls } = setup();
    hls.onPrivateChanged(ROOM, true, 100);
    expect(vi.getTimerCount()).toBe(1);
    end(hls);

    expect(vi.getTimerCount()).toBe(0);
    expect(hls.isPrivate(ROOM)).toBe(false);
  });
});

describe("the periodic check repairs what had no signal", () => {
  it("a mic that opens or is muted restarts the packager with what is there now", async () => {
    const { host, log, runs } = await liveRoom();

    host.inputs = { videoProducerId: "v1", audioProducerId: null };
    await vi.advanceTimersByTimeAsync(1_000);

    expect(log).toEqual(["tell s1 null", "stop 1", "start 2"]);
    expect(runs[1]!.inputs.audioProducerId).toBeNull();
  });

  it("Viewers who came before the Host's picture get a stream once there is one", async () => {
    const { hls, host, log } = setup();
    host.inputs = null;
    hls.addViewer(ROOM, "s1");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(log).toEqual([]);

    host.inputs = LIVE;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(log).toEqual(["start 1"]);
  });
});

describe("a packager that breaks", () => {
  it("Viewers are told, it is cleaned up, and a new one starts after a growing delay", async () => {
    const { log, runs } = await liveRoom();

    runs[0]!.onFailed("ffmpeg exited");
    await settle();
    expect(log).toEqual(["tell s1 null", "stop 1"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(log).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(log.at(-1)).toBe("start 2");

    runs[1]!.onFailed("ffmpeg exited");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(log.at(-1)).toBe("stop 2");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(log.at(-1)).toBe("start 3");
  });

  it("a start that throws is stopped too, so its ports and files are given back", async () => {
    const { hls, log } = setup({ start: () => Promise.reject(new Error("no ports")) });
    hls.addViewer(ROOM, "s1");
    await hls.whenIdle();

    expect(log).toEqual(["start 1", "stop 1"]);
  });
});
