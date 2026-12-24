import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@src/infrastructure/metrics.js", () => ({
  metrics: { roomsActive: { set: vi.fn() } },
}));

const flags = vi.hoisted(() => ({ LIVESTREAM_VIDEO_ENABLED: false }));

vi.mock("@src/config/index.js", () => ({
  config: {
    INSTANCE_ID: "self",
    AWS_REGION: "test-region",
    PUBLIC_IP: "1.2.3.4",
    PORT: 3030,
    LIVESTREAM_AWAY_TIMEOUT_MS: 120_000,
    get LIVESTREAM_VIDEO_ENABLED() {
      return flags.LIVESTREAM_VIDEO_ENABLED;
    },
  },
}));

const clusterProfiles = vi.hoisted(() => [] as unknown[]);
/** What the Host sends in the newest cluster. */
const host = vi.hoisted(() => ({ sending: false }));
const WORKER_PID = 4711;

vi.mock("@src/domains/media/roomMediaCluster.js", () => ({
  RoomMediaCluster: class {
    audioObserver = null;
    router = { rtpCapabilities: {} };
    initialize = vi.fn().mockResolvedValue(undefined);
    setActiveSpeakerDetector = vi.fn();
    onProducerClosed = () => {};
    setOnProducerClosed = (callback: () => void) => {
      this.onProducerClosed = callback;
    };
    isSending = () => host.sending;
    getVideoProducerOf = () => (host.sending ? { paused: false } : undefined);
    getWorkerPids = () => [WORKER_PID];
    /** As the real one: the producers close with it. */
    close = vi.fn(async () => {
      host.sending = false;
      this.onProducerClosed();
    });
    constructor(_wm: unknown, _logger: unknown, profile: unknown) {
      clusterProfiles.push(profile);
    }
  },
}));

vi.mock("@src/domains/media/activeSpeaker.js", () => ({
  ActiveSpeakerDetector: class {
    start = vi.fn();
    stop = vi.fn();
  },
}));

vi.mock("@src/domains/lucky-number/index.js", () => ({
  cancelLuckyNumberRound: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@src/domains/video-player/index.js", () => ({
  clearVideoPlayerForRoom: vi.fn().mockResolvedValue(undefined),
}));

import { RoomManager } from "@src/domains/room/roomManager.js";
import { AUDIO_ROOM_MEDIA_PROFILE } from "@src/domains/media/room-media-profile.js";
import { clearRoomOwner } from "@src/domains/seat/seat.owner.js";

const ROOM = "room-1";

function makeRoomManager(
  getRoomData: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue({
    owner_id: 42,
    max_seats: null,
    kind: "audio",
    is_private: false,
  }),
) {
  const emit = vi.fn();
  const localEmit = vi.fn();
  const workerManager = { setOnWorkerDied: vi.fn() };
  const laravelClient = {
    updateRoomStatus: vi.fn().mockResolvedValue(undefined),
    getRoomData,
  };
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const rm = new RoomManager(
    workerManager as any,
    {} as any,
    { to: () => ({ emit }), local: { to: () => ({ emit: localEmit }) } } as any,
    laravelClient as any,
    {
      forget: vi.fn(),
      flushNow: vi.fn().mockResolvedValue(undefined),
    } as any,
  );
  (rm as any).stateRepo = {
    get: vi.fn().mockResolvedValue(null),
    save: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    markLiveStarted: vi.fn().mockResolvedValue(1),
  };
  /* eslint-enable @typescript-eslint/no-explicit-any */
  return { rm, getRoomData, emit, localEmit, workerManager };
}

const livestreamRoomData = () =>
  vi.fn().mockResolvedValue({
    owner_id: 42,
    max_seats: null,
    kind: "livestream",
    is_private: false,
  });

describe("RoomManager builds each Room's cluster from its Laravel kind", () => {
  let rm: RoomManager | undefined;

  beforeEach(() => {
    clusterProfiles.length = 0;
    flags.LIVESTREAM_VIDEO_ENABLED = false;
    clearRoomOwner(ROOM);
  });

  afterEach(() => {
    rm?.stopLivestreamRooms();
    rm = undefined;
    clearRoomOwner(ROOM);
  });

  it("flag off: never asks Laravel and builds an Audio Room", async () => {
    const h = makeRoomManager(livestreamRoomData());
    rm = h.rm;

    await rm.getOrCreateRoom(ROOM);

    expect(h.getRoomData).not.toHaveBeenCalled();
    expect(clusterProfiles).toEqual([AUDIO_ROOM_MEDIA_PROFILE]);
    expect(clusterProfiles[0]).toBe(AUDIO_ROOM_MEDIA_PROFILE);
    expect(rm.livestreamHostOf(ROOM)).toBeNull();
  });

  it("flag on, kind audio: builds an Audio Room", async () => {
    flags.LIVESTREAM_VIDEO_ENABLED = true;
    const h = makeRoomManager();
    rm = h.rm;

    await rm.getOrCreateRoom(ROOM);

    expect(h.getRoomData).toHaveBeenCalledWith(ROOM);
    expect(clusterProfiles[0]).toBe(AUDIO_ROOM_MEDIA_PROFILE);
    expect(rm.livestreamHostOf(ROOM)).toBeNull();
  });

  it("flag on, kind livestream: builds a video Room and opens it with the owner as Host", async () => {
    flags.LIVESTREAM_VIDEO_ENABLED = true;
    const h = makeRoomManager(livestreamRoomData());
    rm = h.rm;

    await rm.getOrCreateRoom(ROOM);

    expect(clusterProfiles[0]).toMatchObject({
      kind: "livestream",
      supportsVideo: true,
    });
    expect(rm.livestreamHostOf(ROOM)).toBe("42");
  });

  it("flag on, lookup fails: still creates the Room, as an Audio Room", async () => {
    flags.LIVESTREAM_VIDEO_ENABLED = true;
    const h = makeRoomManager(
      vi.fn().mockRejectedValue(new Error("Laravel down")),
    );
    rm = h.rm;

    await expect(rm.getOrCreateRoom(ROOM)).resolves.toBeDefined();

    expect(clusterProfiles[0]).toBe(AUDIO_ROOM_MEDIA_PROFILE);
    expect(rm.livestreamHostOf(ROOM)).toBeNull();
  });

  it("flag on, a private Livestream Room: one Laravel read gives both facts", async () => {
    flags.LIVESTREAM_VIDEO_ENABLED = true;
    const h = makeRoomManager(
      vi.fn().mockResolvedValue({
        owner_id: 42,
        max_seats: null,
        kind: "livestream",
        is_private: true,
      }),
    );
    rm = h.rm;

    await rm.getOrCreateRoom(ROOM);

    expect(h.getRoomData).toHaveBeenCalledTimes(1);
    expect(rm.livestreamHostOf(ROOM)).toBe("42");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((rm as any).stateRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ isPrivate: true }),
    );
  });

  it("closeRoom forgets the Livestream Room", async () => {
    flags.LIVESTREAM_VIDEO_ENABLED = true;
    rm = makeRoomManager(livestreamRoomData()).rm;
    await rm.getOrCreateRoom(ROOM);

    await rm.closeRoom(ROOM);

    expect(rm.livestreamHostOf(ROOM)).toBeNull();
  });

  it("evictLocalRoom forgets the Livestream Room", async () => {
    flags.LIVESTREAM_VIDEO_ENABLED = true;
    rm = makeRoomManager(livestreamRoomData()).rm;
    await rm.getOrCreateRoom(ROOM);

    await rm.evictLocalRoom(ROOM);

    expect(rm.livestreamHostOf(ROOM)).toBeNull();
  });
});

describe("RoomManager ends an absence of the Host with the Room", () => {
  const LATER = 10 * 60_000;
  let h: ReturnType<typeof makeRoomManager>;

  beforeEach(async () => {
    vi.useFakeTimers();
    flags.LIVESTREAM_VIDEO_ENABLED = true;
    host.sending = false;
    clearRoomOwner(ROOM);
    h = makeRoomManager(livestreamRoomData());
    await h.rm.getOrCreateRoom(ROOM);
    host.sending = true;
    h.rm.livestreamHostAway.pictureStarted(ROOM);
  });

  afterEach(() => {
    h.rm.stopLivestreamRooms();
    clearRoomOwner(ROOM);
    vi.useRealTimers();
  });

  const hostLeaves = () => {
    host.sending = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (h.rm.getRoom(ROOM) as any).onProducerClosed();
  };
  const closeReasons = () =>
    h.emit.mock.calls.filter((c) => c[0] === "room:closed").map((c) => c[1].reason);

  it("a producer close starts it, and the timeout closes the Room", async () => {
    hostLeaves();
    expect(h.localEmit.mock.calls.map((c) => c[0])).toEqual(["room:hostAway"]);

    await vi.advanceTimersByTimeAsync(120_000);

    expect(closeReasons()).toEqual(["host_away_timeout"]);
    expect(h.rm.getRoom(ROOM)).toBeUndefined();
  });

  it("a move that is cancelled after the timeout leaves the live of a Host who came back", async () => {
    hostLeaves();
    h.rm.markMovingAway(ROOM);
    await vi.advanceTimersByTimeAsync(121_000);

    host.sending = true;
    h.rm.livestreamHostAway.pictureStarted(ROOM);
    h.rm.unmarkMovingAway(ROOM);
    await vi.advanceTimersByTimeAsync(LATER);

    expect(closeReasons()).toEqual([]);
    expect(h.rm.getRoom(ROOM)).toBeDefined();
  });

  it("a move that is cancelled after the timeout ends the live of a Host who is still away", async () => {
    hostLeaves();
    h.rm.markMovingAway(ROOM);
    await vi.advanceTimersByTimeAsync(121_000);
    expect(closeReasons()).toEqual([]);

    h.rm.unmarkMovingAway(ROOM);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(closeReasons()).toEqual(["host_away_timeout"]);
  });

  const workerDies = async () => {
    await h.workerManager.setOnWorkerDied.mock.calls[0]![0](WORKER_PID);
  };
  it.each([
    ["closeRoom", () => h.rm.closeRoom(ROOM, "livestream_ended"), ["livestream_ended"]],
    ["evictLocalRoom", () => h.rm.evictLocalRoom(ROOM), []],
    ["worker death", workerDies, ["worker_died"]],
    [
      "worker death when the close fails",
      async () => {
        vi.spyOn(h.rm, "closeRoom").mockRejectedValue(new Error("redis down"));
        await workerDies();
      },
      [],
    ],
    ["stopLivestreamRooms", async () => h.rm.stopLivestreamRooms(), []],
  ])("%s clears the timer", async (_name, end, reasons) => {
    hostLeaves();
    const closeRoom = vi.spyOn(h.rm, "closeRoom");

    await end();
    closeRoom.mockClear();
    await vi.advanceTimersByTimeAsync(LATER);

    expect(h.rm.livestreamHostAway.statusOf(ROOM)).toEqual({ hostLive: false, hostAway: null });
    expect(closeRoom).not.toHaveBeenCalled();
    expect(closeReasons()).toEqual(reasons);
  });

  it.each([
    ["closeRoom", () => h.rm.closeRoom(ROOM, "livestream_ended")],
    ["evictLocalRoom", () => h.rm.evictLocalRoom(ROOM)],
  ])("the producers that %s closes start none", async (_name, end) => {
    await end();
    await vi.advanceTimersByTimeAsync(LATER);

    expect(h.localEmit).not.toHaveBeenCalled();
  });
});
