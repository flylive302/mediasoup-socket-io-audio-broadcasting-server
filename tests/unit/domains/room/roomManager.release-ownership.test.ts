import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@src/infrastructure/metrics.js", () => ({
  metrics: { roomsActive: { set: vi.fn() } },
}));

vi.mock("@src/config/index.js", () => ({
  config: { INSTANCE_ID: "self", AWS_REGION: "ap-south-1", PUBLIC_IP: "1.2.3.4", PORT: 3030 },
}));

import { RoomManager } from "@src/domains/room/roomManager.js";
import { logger } from "@src/infrastructure/logger.js";

const HEARTBEAT_MS = 30_000;

function makeRoomManager(heldRoomIds: string[]) {
  const emit = vi.fn();
  const statusCoalescer = { flushNow: vi.fn(async () => {}), forget: vi.fn() };
  const seatRepository = { clearRoom: vi.fn(async () => {}) };
  const stateRepo = {
    get: vi.fn(async (id: string) => ({ id, mode: "interactive" })),
    delete: vi.fn(async () => {}),
  };
  const broadcastClosed = vi.fn();
  const registry = {
    cleanup: vi.fn(async () => {}),
    refreshOwnership: vi.fn(async () => "held"),
    registerOrigin: vi.fn(async () => {}),
    forgetOwnerCache: vi.fn(),
    releaseOwnership: vi.fn(async (roomIds: string[]) => ({
      rooms: roomIds.length,
      released: roomIds.length,
      failed: 0,
    })),
  };
  const rm = new RoomManager(
    { setOnWorkerDied: vi.fn() } as any,
    {} as any,
    { to: () => ({ emit }) } as any,
    {} as any,
    statusCoalescer as any,
    seatRepository as any,
  );
  (rm as any).stateRepo = stateRepo;
  const clusters = heldRoomIds.map((roomId) => {
    const cluster = { close: vi.fn(async () => {}) };
    (rm as any).rooms.set(roomId, cluster);
    return cluster;
  });
  rm.setBroadcastClosedHook(broadcastClosed);

  /** Every way a close can reach something another box may own by now. */
  const effects = {
    emit,
    statusPost: statusCoalescer.flushNow,
    claimDelete: registry.cleanup,
    seatDelete: seatRepository.clearRoom,
    stateRead: stateRepo.get,
    stateDelete: stateRepo.delete,
    broadcastClosed,
  };
  return { rm, registry, clusters, effects };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("RoomManager.releaseOwnership", () => {
  it("releases every Room this box holds, under its own instance id", async () => {
    const { rm, registry } = makeRoomManager(["r1", "r2"]);
    rm.setRoomRegistry(registry as any);

    expect(await rm.releaseOwnership()).toEqual({ rooms: 2, released: 2, failed: 0 });
    expect(registry.releaseOwnership).toHaveBeenCalledExactlyOnceWith(["r1", "r2"], "self");
  });

  it("releases nothing when no registry is set", async () => {
    const { rm } = makeRoomManager(["r1"]);
    expect(await rm.releaseOwnership()).toEqual({ rooms: 0, released: 0, failed: 0 });
  });

  it("sends no ownership refresh afterwards once the heartbeat is stopped", async () => {
    const { rm, registry } = makeRoomManager(["r1"]);
    rm.setRoomRegistry(registry as any);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
    expect(registry.refreshOwnership).toHaveBeenCalledOnce();

    rm.stopOwnershipHeartbeat();
    await rm.releaseOwnership();
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 4);

    expect(registry.refreshOwnership).toHaveBeenCalledOnce();
  });
});

describe("RoomManager.closeRoom around the release", () => {
  it.each([
    ["a Room held here", "held"],
    ["a Room not held here", "orphan"],
  ])("does nothing for %s once the claims are being released", async (_name, roomId) => {
    const { rm, registry, clusters, effects } = makeRoomManager(["held"]);
    rm.setRoomRegistry(registry as any);

    const release = rm.releaseOwnership();
    vi.mocked(logger.info).mockClear();
    await rm.closeRoom(roomId, "inactivity");
    await release;

    for (const [name, effect] of Object.entries(effects)) {
      expect(effect, name).not.toHaveBeenCalled();
    }
    expect(clusters[0]!.close).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledOnce();
  });

  it("still closes a held Room completely before the release", async () => {
    const { rm, registry, clusters, effects } = makeRoomManager(["held"]);
    rm.setRoomRegistry(registry as any);

    await rm.closeRoom("held", "inactivity");

    expect(effects.emit).toHaveBeenCalledWith(
      "room:closed",
      expect.objectContaining({ roomId: "held", reason: "inactivity" }),
    );
    expect(effects.statusPost).toHaveBeenCalledWith(
      "held",
      expect.objectContaining({ is_live: false }),
    );
    expect(effects.claimDelete).toHaveBeenCalledWith("held");
    expect(effects.seatDelete).toHaveBeenCalledWith("held");
    expect(effects.stateDelete).toHaveBeenCalledWith("held");
    expect(clusters[0]!.close).toHaveBeenCalledOnce();
  });

  it("still reaps an orphan before the release", async () => {
    const { rm, registry, effects } = makeRoomManager([]);
    rm.setRoomRegistry(registry as any);

    await rm.closeRoom("orphan", "inactivity");

    expect(effects.emit).toHaveBeenCalledWith("room:closed", expect.anything());
    expect(effects.statusPost).toHaveBeenCalledWith(
      "orphan",
      expect.objectContaining({ is_live: false }),
    );
    expect(effects.seatDelete).toHaveBeenCalledWith("orphan");
    expect(effects.stateDelete).toHaveBeenCalledWith("orphan");
  });
});

describe("RoomManager — a Room that moves to another box", () => {
  function moving() {
    const world = makeRoomManager(["held"]);
    world.rm.setRoomRegistry(world.registry as any);
    world.rm.markMovingAway("held");
    return world;
  }

  it("skips a close of the Room, before and after its cluster is gone", async () => {
    const { rm, clusters, effects } = moving();
    await rm.closeRoom("held", "inactivity");
    expect(clusters[0]!.close).not.toHaveBeenCalled();
    for (const [name, effect] of Object.entries(effects)) expect(effect, name).not.toHaveBeenCalled();

    await rm.evictLocalRoom("held");
    effects.broadcastClosed.mockClear();
    await rm.closeRoom("held", "inactivity");
    for (const [name, effect] of Object.entries(effects)) expect(effect, name).not.toHaveBeenCalled();
  });

  it("gives up only the claim of that Room", async () => {
    const { rm, registry } = moving();
    expect(rm.isMovingAway("held")).toBe(true);
    expect(rm.isClaimReleased("held")).toBe(false);

    await rm.releaseRoomClaim("held");

    expect(registry.releaseOwnership).toHaveBeenCalledExactlyOnceWith(["held"], "self");
    expect(rm.isClaimReleased("held")).toBe(true);
    expect(rm.isMovingAway("held")).toBe(true);
  });

  it("carries out the skipped close when the Room stays after all", async () => {
    const { rm, effects } = moving();
    await rm.closeRoom("held", "livestream_ended");

    rm.unmarkMovingAway("held");
    await vi.advanceTimersByTimeAsync(0);

    expect(rm.isMovingAway("held")).toBe(false);
    expect(effects.emit).toHaveBeenCalledWith(
      "room:closed",
      expect.objectContaining({ roomId: "held", reason: "livestream_ended" }),
    );
  });

  it("closes nothing on unmark when no close was skipped, or the Room left", async () => {
    const quiet = moving();
    quiet.rm.unmarkMovingAway("held");
    await vi.advanceTimersByTimeAsync(0);
    expect(quiet.effects.emit).not.toHaveBeenCalled();

    const left = moving();
    await left.rm.closeRoom("held", "inactivity");
    await left.rm.evictLocalRoom("held");
    left.rm.unmarkMovingAway("held");
    await vi.advanceTimersByTimeAsync(0);
    expect(left.effects.stateRead).not.toHaveBeenCalled();
    expect(left.effects.emit).not.toHaveBeenCalled();
  });

  it("pins nothing and rewrites no origin info when a heartbeat answer comes late", async () => {
    const { rm, registry } = makeRoomManager(["held"]);
    const assertRoomPin = vi.fn(async () => true);
    (rm as any).laravelClient = { assertRoomPin };
    let answer!: (result: string) => void;
    registry.refreshOwnership.mockReturnValue(new Promise<string>((r) => (answer = r)));
    rm.setRoomRegistry(registry as any);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
    expect(registry.refreshOwnership).toHaveBeenCalledOnce();

    rm.markMovingAway("held");
    answer("reclaimed");
    await vi.advanceTimersByTimeAsync(0);

    expect(assertRoomPin).not.toHaveBeenCalled();
    expect(registry.registerOrigin).not.toHaveBeenCalled();
  });

  it("a shutdown also gives up the claim of a Room whose move it cuts short", async () => {
    const { rm, registry } = makeRoomManager(["held", "other"]);
    rm.setRoomRegistry(registry as any);
    rm.markMovingAway("held");
    await rm.evictLocalRoom("held");

    await rm.releaseOwnership();

    expect(registry.releaseOwnership.mock.calls[0]![0].toSorted()).toEqual(["held", "other"]);
  });
});
