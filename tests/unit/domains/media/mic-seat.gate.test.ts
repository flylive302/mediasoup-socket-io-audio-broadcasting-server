import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@src/config/index.js", () => ({ config: {} }));
vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@src/infrastructure/metrics.js", () => ({
  metrics: { mediaSeatGateRejections: { inc: vi.fn() } },
}));

import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";
import type { SeatHeld } from "@src/domains/seat/seat.types.js";
import { refuseMicWithoutSeat } from "@src/domains/media/mic-seat.gate.js";
import { logger } from "@src/infrastructure/logger.js";
import { metrics } from "@src/infrastructure/metrics.js";
import { __resetDedupe } from "@src/infrastructure/sentry/dedupe.js";

const ROOM = "room-1";
const NOT_SEATED = { success: false, error: "You are not seated" };

function setup(
  seatHeld: SeatHeld,
  { kind = "audio", edge }: { kind?: "audio" | "livestream"; edge?: boolean } = {},
) {
  const readSeatHeld = vi.fn(async () => seatHeld);
  const context = {
    seatRepository: { readSeatHeld },
    roomManager: { getRoom: () => ({ kind }) },
    cascadeCoordinator: edge === undefined ? null : { isEdgeRoom: () => edge },
  } as unknown as AppContext;
  return { context, readSeatHeld };
}

const socketOf = (id: string) => ({ id, data: { user: { id: 42 } } }) as unknown as Socket;

describe("refuseMicWithoutSeat", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetDedupe();
  });

  it("refuses a mic when the user holds no Seat", async () => {
    const { context, readSeatHeld } = setup("none");

    expect(await refuseMicWithoutSeat(ROOM, "mic", socketOf("s1"), context)).toEqual(NOT_SEATED);
    expect(readSeatHeld).toHaveBeenCalledWith(ROOM, "42");
  });

  it("allows a seated user silently", async () => {
    const { context } = setup("held");

    expect(await refuseMicWithoutSeat(ROOM, "mic", socketOf("s1"), context)).toBeNull();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(metrics.mediaSeatGateRejections.inc).not.toHaveBeenCalled();
  });

  it("still gates a mic on the Room's origin when cascade is on", async () => {
    const { context } = setup("none", { edge: false });

    expect(await refuseMicWithoutSeat(ROOM, "mic", socketOf("s1"), context)).toEqual(NOT_SEATED);
  });

  it.each([
    ["music", "music", {}],
    ["a mic in a Livestream Room", "mic", { kind: "livestream" }],
    ["a mic in an edge Room", "mic", { edge: true }],
  ] as const)("allows %s without reading Seats", async (_name, source, room) => {
    const { context, readSeatHeld } = setup("none", room);

    expect(await refuseMicWithoutSeat(ROOM, source, socketOf("s1"), context)).toBeNull();
    expect(readSeatHeld).not.toHaveBeenCalled();
  });

  it("counts every refusal, without labels, but logs once per socket", async () => {
    const { context } = setup("none");

    for (let i = 0; i < 3; i++) await refuseMicWithoutSeat(ROOM, "mic", socketOf("s1"), context);
    await refuseMicWithoutSeat(ROOM, "mic", socketOf("s2"), context);

    expect(vi.mocked(metrics.mediaSeatGateRejections.inc).mock.calls).toEqual([[], [], [], []]);
    expect(vi.mocked(logger.warn).mock.calls.map((c) => c[0])).toEqual([
      { roomId: ROOM, userId: 42, socketId: "s1" },
      { roomId: ROOM, userId: 42, socketId: "s2" },
    ]);
  });

  it("allows a mic when the Seats could not be read, logging once per socket", async () => {
    const { context } = setup("unknown");

    for (let i = 0; i < 3; i++) {
      expect(await refuseMicWithoutSeat(ROOM, "mic", socketOf("s1"), context)).toBeNull();
    }

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(metrics.mediaSeatGateRejections.inc).not.toHaveBeenCalled();
  });

  it("an allowed-unread log does not hide the same socket's later refusal log", async () => {
    await refuseMicWithoutSeat(ROOM, "mic", socketOf("s1"), setup("unknown").context);
    await refuseMicWithoutSeat(ROOM, "mic", socketOf("s1"), setup("none").context);

    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});
