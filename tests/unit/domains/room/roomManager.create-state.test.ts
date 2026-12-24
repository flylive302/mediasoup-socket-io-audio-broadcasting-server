import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// room-battery-perf/05: doCreateRoom must be create-if-absent on room:state.
// The state key lives in the per-REGION shared Redis, so a second instance in
// the region creating its local cluster (same-region cascade edge) must never
// clobber the origin's live participantCount/seatCount/seatCountSource back
// to defaults — that reset reopened the "default" seat-count claim window.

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
    get LIVESTREAM_VIDEO_ENABLED() {
      return flags.LIVESTREAM_VIDEO_ENABLED;
    },
  },
}));

vi.mock("@src/domains/media/roomMediaCluster.js", () => ({
  RoomMediaCluster: class {
    audioObserver = null;
    router = { rtpCapabilities: {} };
    initialize = vi.fn().mockResolvedValue(undefined);
    close = vi.fn().mockResolvedValue(undefined);
    setActiveSpeakerDetector = vi.fn();
  },
}));

vi.mock("@src/domains/media/activeSpeaker.js", () => ({
  ActiveSpeakerDetector: class {
    start = vi.fn();
    stop = vi.fn();
  },
}));

import { RoomManager } from "@src/domains/room/roomManager.js";

function makeRoomManager(getRoomData = vi.fn()) {
  const workerManager = { setOnWorkerDied: vi.fn() } as any;
  const redis = {} as any;
  const io = {} as any;
  const laravelClient = {
    updateRoomStatus: vi.fn().mockResolvedValue(undefined),
    getRoomData,
  } as any;
  const statusCoalescer = { forget: vi.fn() } as any;
  const rm = new RoomManager(
    workerManager,
    redis,
    io,
    laravelClient,
    statusCoalescer,
  );
  return rm;
}

describe("RoomManager room-state creation (room-battery-perf/05)", () => {
  let rm: RoomManager;
  let stateRepo: { get: ReturnType<typeof vi.fn>; save: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    rm = makeRoomManager();
    stateRepo = {
      get: vi.fn().mockResolvedValue(null),
      save: vi.fn().mockResolvedValue(undefined),
    };
    (rm as any).stateRepo = stateRepo;
  });

  it("writes default state (source 'default') when no room:state exists", async () => {
    await rm.getOrCreateRoom("room-1");

    expect(stateRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "room-1",
        seatCount: 15,
        seatCountSource: "default",
        participantCount: 0,
      }),
    );
  });

  it("preserves existing room:state (does NOT clobber the origin's live state)", async () => {
    stateRepo.get.mockResolvedValue({
      id: "room-1",
      status: "ACTIVE",
      participantCount: 7,
      seatCount: 25,
      seatCountSource: "laravel",
      mode: "interactive",
      createdAt: 1,
      lastActivityAt: 2,
    });

    await rm.getOrCreateRoom("room-1");

    expect(stateRepo.save).not.toHaveBeenCalled();
  });
});

describe("RoomManager stores whether a new Room is private", () => {
  const existing = {
    id: "room-1",
    status: "ACTIVE",
    participantCount: 7,
    seatCount: 25,
    seatCountSource: "laravel",
    mode: "interactive",
    isPrivate: true,
    createdAt: 1,
    lastActivityAt: 2,
  };
  const answers = (is_private: boolean | null) =>
    vi.fn().mockResolvedValue({ owner_id: 42, max_seats: null, kind: "audio", is_private });
  const laravelDown = () => vi.fn().mockRejectedValue(new Error("Laravel down"));

  beforeEach(() => {
    flags.LIVESTREAM_VIDEO_ENABLED = true;
  });
  afterEach(() => {
    flags.LIVESTREAM_VIDEO_ENABLED = false;
  });

  function create(getRoomData: ReturnType<typeof vi.fn>, stored: object | null) {
    const rm = makeRoomManager(getRoomData);
    const stateRepo = {
      get: vi.fn().mockResolvedValue(stored),
      save: vi.fn().mockResolvedValue(undefined),
      setPrivate: vi.fn().mockResolvedValue(undefined),
    };
    (rm as any).stateRepo = stateRepo;
    return { stateRepo, created: rm.getOrCreateRoom("room-1") };
  }

  it.each([true, false])("a new Room is saved with the known fact: %s", async (isPrivate) => {
    const { stateRepo, created } = create(answers(isPrivate), null);
    await created;

    expect(stateRepo.save).toHaveBeenCalledTimes(1);
    expect(stateRepo.save).toHaveBeenCalledWith(expect.objectContaining({ isPrivate }));
    expect(stateRepo.setPrivate).not.toHaveBeenCalled();
  });

  it.each([
    ["an old backend", answers(null)],
    ["a failed lookup", laravelDown()],
  ])("a new Room starts as not private after %s", async (_name, getRoomData) => {
    const { stateRepo, created } = create(getRoomData, null);
    await created;

    expect(stateRepo.save).toHaveBeenCalledTimes(1);
    expect(stateRepo.save.mock.calls[0]![0]).not.toHaveProperty("isPrivate");
  });

  it.each([true, false])("an existing Room is refreshed to %s, and only that field", async (isPrivate) => {
    const { stateRepo, created } = create(answers(isPrivate), existing);
    await created;

    expect(stateRepo.setPrivate).toHaveBeenCalledExactlyOnceWith("room-1", isPrivate);
    expect(stateRepo.save).not.toHaveBeenCalled();
  });

  it.each([
    ["an old backend", answers(null)],
    ["a failed lookup", laravelDown()],
  ])("an existing Room keeps its stored value after %s", async (_name, getRoomData) => {
    const { stateRepo, created } = create(getRoomData, existing);
    await created;

    expect(stateRepo.setPrivate).not.toHaveBeenCalled();
    expect(stateRepo.save).not.toHaveBeenCalled();
  });

  it("a failed refresh never costs the Room", async () => {
    const rm = makeRoomManager(answers(false));
    (rm as any).stateRepo = {
      get: vi.fn().mockResolvedValue(existing),
      save: vi.fn(),
      setPrivate: vi.fn().mockRejectedValue(new Error("redis down")),
    };

    await expect(rm.getOrCreateRoom("room-1")).resolves.toBeDefined();
    expect(rm.getRoom("room-1")).toBeDefined();
  });

  it("flag off: asks Laravel nothing and leaves the stored value alone", async () => {
    flags.LIVESTREAM_VIDEO_ENABLED = false;
    const getRoomData = answers(false);
    const { stateRepo, created } = create(getRoomData, existing);
    await created;

    expect(getRoomData).not.toHaveBeenCalled();
    expect(stateRepo.setPrivate).not.toHaveBeenCalled();
  });
});
