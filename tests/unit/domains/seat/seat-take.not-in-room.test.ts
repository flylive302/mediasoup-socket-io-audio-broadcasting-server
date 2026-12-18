import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@src/config/index.js", () => ({ config: { DEFAULT_SEAT_COUNT: 15 } }));
vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@src/infrastructure/metrics.js", () => ({
  metrics: {
    eventsTotal: { inc: vi.fn() },
    eventLatency: { observe: vi.fn() },
    seatRoomGateRejections: { inc: vi.fn() },
  },
}));
vi.mock("@src/shared/room-emit.js", () => ({ emitToRoom: vi.fn() }));

import { takeSeatHandler } from "@src/domains/seat/handlers/take-seat.handler.js";
import { emitToRoom } from "@src/shared/room-emit.js";
import { Errors } from "@src/shared/errors.js";
import { metrics } from "@src/infrastructure/metrics.js";

function makeContext() {
  return {
    roomManager: {
      // No local cluster: an Audio Room, so the Livestream seat gate passes.
      getRoom: vi.fn().mockReturnValue(undefined),
      state: { get: vi.fn().mockResolvedValue({ seatCount: 15 }) },
    },
    seatRepository: {
      takeSeat: vi.fn().mockResolvedValue({ success: true }),
      getSeats: vi.fn().mockResolvedValue([]),
    },
    autoCloseService: { recordActivity: vi.fn().mockResolvedValue(undefined) },
    cascadeRelay: null,
    io: {},
  };
}

function makeSocket(rooms: string[]) {
  return { data: { user: { id: 42 } }, rooms: new Set(rooms), nsp: {} };
}

describe("seat:take from a socket that never joined the room", () => {
  beforeEach(() => vi.clearAllMocks());

  it("control: a socket in the room takes the seat", async () => {
    const context = makeContext();
    const ack = vi.fn();

    await takeSeatHandler(makeSocket(["room-1"]) as never, context as never)(
      { roomId: "room-1", seatIndex: 3 },
      ack,
    );

    expect(ack).toHaveBeenCalledWith({ success: true });
    expect(context.seatRepository.takeSeat).toHaveBeenCalledOnce();
    expect(metrics.seatRoomGateRejections.inc).not.toHaveBeenCalled();
  });

  it("is refused with NOT_IN_ROOM and writes no seat", async () => {
    const context = makeContext();
    const ack = vi.fn();

    await takeSeatHandler(makeSocket([]) as never, context as never)(
      { roomId: "room-1", seatIndex: 3 },
      ack,
    );

    // Same answer seat:reaction gives for this gate.
    expect(ack).toHaveBeenCalledWith({ success: false, error: Errors.NOT_IN_ROOM });
    expect(context.seatRepository.takeSeat).not.toHaveBeenCalled();
    expect(metrics.seatRoomGateRejections.inc).toHaveBeenCalledExactlyOnceWith({ event: "seat:take" });
    expect(emitToRoom).not.toHaveBeenCalled();
  });
});
