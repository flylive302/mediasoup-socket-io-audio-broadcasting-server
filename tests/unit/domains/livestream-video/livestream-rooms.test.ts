import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  LivestreamRooms,
  VIEWER_COUNT_INTERVAL_MS,
} from "@src/domains/livestream-video/livestream-rooms.js";
import { logger } from "@src/infrastructure/logger.js";

function setup(counts: Record<string, number | null> = {}) {
  const emit = vi.fn();
  const readCount = vi.fn(async (roomId: string) => counts[roomId] ?? null);
  const isEdge = vi.fn(() => false);
  const rooms = new LivestreamRooms({ emit, readCount, isEdge });
  return { rooms, emit, readCount, isEdge, counts };
}

const tick = () => vi.advanceTimersByTimeAsync(VIEWER_COUNT_INTERVAL_MS);

describe("LivestreamRooms viewer-count timer", () => {
  let rooms: LivestreamRooms | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    rooms?.stopAll();
    rooms = undefined;
    vi.useRealTimers();
  });

  it("emits nothing before one interval has passed", async () => {
    const h = setup({ r1: 3 });
    rooms = h.rooms;
    rooms.open("r1", "42");

    await vi.advanceTimersByTimeAsync(VIEWER_COUNT_INTERVAL_MS - 1);

    expect(h.readCount).not.toHaveBeenCalled();
    expect(h.emit).not.toHaveBeenCalled();
  });

  it("emits the read count at the interval", async () => {
    const h = setup({ r1: 3 });
    rooms = h.rooms;
    rooms.open("r1", "42");

    await tick();

    expect(h.emit).toHaveBeenCalledExactlyOnceWith("r1", 3);
  });

  it("does not emit an unchanged count, and emits again once it changes", async () => {
    const h = setup({ r1: 3 });
    rooms = h.rooms;
    rooms.open("r1", "42");

    await tick();
    await tick();
    expect(h.emit).toHaveBeenCalledTimes(1);

    h.counts.r1 = 5;
    await tick();
    expect(h.emit).toHaveBeenCalledTimes(2);
    expect(h.emit).toHaveBeenLastCalledWith("r1", 5);
  });

  it("stops reading and emitting once the Room is closed", async () => {
    const h = setup({ r1: 3 });
    rooms = h.rooms;
    rooms.open("r1", "42");

    rooms.close("r1");
    await tick();

    expect(h.readCount).not.toHaveBeenCalled();
    expect(h.emit).not.toHaveBeenCalled();
    expect(rooms.hostUserId("r1")).toBeNull();
  });

  it("close on an unknown Room is a no-op", () => {
    const h = setup();
    rooms = h.rooms;

    expect(() => rooms?.close("nope")).not.toThrow();
  });

  it("stopAll stops every Room", async () => {
    const h = setup({ r1: 3, r2: 4 });
    rooms = h.rooms;
    rooms.open("r1", "42");
    rooms.open("r2", "43");

    rooms.stopAll();
    await tick();

    expect(h.readCount).not.toHaveBeenCalled();
    expect(rooms.hostUserId("r1")).toBeNull();
    expect(rooms.hostUserId("r2")).toBeNull();
  });

  it("opening twice keeps one timer and the first Host", async () => {
    const h = setup({ r1: 3 });
    rooms = h.rooms;
    rooms.open("r1", "42");
    rooms.open("r1", "99");

    await tick();

    expect(h.readCount).toHaveBeenCalledTimes(1);
    expect(rooms.hostUserId("r1")).toBe("42");
  });

  it("never reads an edge Room", async () => {
    const h = setup({ r1: 3 });
    rooms = h.rooms;
    h.isEdge.mockReturnValue(true);
    rooms.open("r1", "42");

    await tick();

    expect(h.readCount).not.toHaveBeenCalled();
    expect(h.emit).not.toHaveBeenCalled();
  });

  it("a rejected read does not throw, and the next tick still emits", async () => {
    const h = setup({ r1: 3 });
    rooms = h.rooms;
    h.readCount.mockRejectedValueOnce(new Error("redis down"));
    rooms.open("r1", "42");

    await tick();
    expect(h.emit).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ roomId: "r1" }),
      expect.any(String),
    );

    await tick();
    expect(h.emit).toHaveBeenCalledExactlyOnceWith("r1", 3);
  });

  it("a null read emits nothing", async () => {
    const h = setup({ r1: null });
    rooms = h.rooms;
    rooms.open("r1", "42");

    await tick();

    expect(h.readCount).toHaveBeenCalledTimes(1);
    expect(h.emit).not.toHaveBeenCalled();
  });

  it("skips a tick while the previous read is still in flight", async () => {
    const h = setup();
    rooms = h.rooms;
    let resolveRead: (n: number) => void = () => {};
    h.readCount.mockImplementationOnce(
      () => new Promise<number>((resolve) => (resolveRead = resolve)),
    );
    rooms.open("r1", "42");

    await tick();
    await tick();
    expect(h.readCount).toHaveBeenCalledTimes(1);

    resolveRead(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.emit).toHaveBeenCalledExactlyOnceWith("r1", 2);
  });

  it("remembers the Host it was opened with", () => {
    const h = setup();
    rooms = h.rooms;
    rooms.open("r1", "42");

    expect(rooms.hostUserId("r1")).toBe("42");
    expect(rooms.hostUserId("r2")).toBeNull();
  });
});
