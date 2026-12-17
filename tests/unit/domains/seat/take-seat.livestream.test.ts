import { beforeEach, describe, expect, it, vi } from "vitest";

// `src/config` validates env via Zod at module load and `process.env` is empty in CI.
vi.mock("@src/config/index.js", () => ({
  config: { DEFAULT_SEAT_COUNT: 15, LIVESTREAM_VIDEO_ENABLED: true },
}));
vi.mock("@src/config/mediasoup.js", () => ({
  mediasoupConfig: { router: { mediaCodecs: [] }, maxIncomingBitrate: 0 },
}));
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
import { clearRoomOwner } from "@src/domains/seat/seat.owner.js";
import { Errors } from "@src/shared/errors.js";

const ROOM = "room-1";
const HOST_ID = 42;

function makeContext(opts: { kind: "audio" | "livestream" | null; ownerId?: number; ownerFails?: boolean }) {
  const getRoomData = opts.ownerFails
    ? vi.fn().mockRejectedValue(new Error("laravel down"))
    : vi.fn().mockResolvedValue({ owner_id: opts.ownerId ?? HOST_ID, kind: opts.kind ?? "audio", max_seats: null });
  return {
    roomManager: {
      getRoom: vi.fn(() => (opts.kind ? { kind: opts.kind } : undefined)),
      state: { get: vi.fn().mockResolvedValue({ seatCount: 15 }) },
    },
    seatRepository: {
      takeSeat: vi.fn().mockResolvedValue({ success: true }),
      getSeats: vi.fn().mockResolvedValue([]),
    },
    laravelClient: { getRoomData },
    autoCloseService: { recordActivity: vi.fn().mockResolvedValue(undefined) },
    cascadeRelay: null,
    io: {},
  };
}

const socket = { data: { user: { id: HOST_ID } }, rooms: new Set([ROOM]), nsp: {} };

async function take(context: ReturnType<typeof makeContext>, seatIndex: number) {
  const ack = vi.fn();
  await takeSeatHandler(socket as never, context as never)({ roomId: ROOM, seatIndex }, ack);
  return ack;
}

describe("seat:take in an Audio Room", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRoomOwner(ROOM);
  });

  it.each([
    ["an audio cluster", "audio" as const],
    ["no local cluster", null],
  ])("with %s makes no Laravel read and takes the seat as today", async (_label, kind) => {
    const context = makeContext({ kind });

    const ack = await take(context, 3);

    expect(ack).toHaveBeenCalledExactlyOnceWith({ success: true });
    expect(context.laravelClient.getRoomData).not.toHaveBeenCalled();
    expect(context.seatRepository.takeSeat).toHaveBeenCalledExactlyOnceWith(ROOM, String(HOST_ID), 3, 15);
  });
});

describe("seat:take in a Livestream Room", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRoomOwner(ROOM);
  });

  it("lets the owner take Seat 0", async () => {
    const context = makeContext({ kind: "livestream" });

    const ack = await take(context, 0);

    expect(ack).toHaveBeenCalledExactlyOnceWith({ success: true });
    expect(context.seatRepository.takeSeat).toHaveBeenCalledExactlyOnceWith(ROOM, String(HOST_ID), 0, 15);
  });

  it("refuses the owner on any other Seat without asking Laravel", async () => {
    const context = makeContext({ kind: "livestream" });

    const ack = await take(context, 3);

    expect(ack).toHaveBeenCalledExactlyOnceWith({ success: false, error: Errors.NOT_HOST });
    expect(context.laravelClient.getRoomData).not.toHaveBeenCalled();
    expect(context.seatRepository.takeSeat).not.toHaveBeenCalled();
  });

  it("refuses a non-owner on Seat 0", async () => {
    const context = makeContext({ kind: "livestream", ownerId: 7 });

    const ack = await take(context, 0);

    expect(ack).toHaveBeenCalledExactlyOnceWith({ success: false, error: Errors.NOT_HOST });
    expect(context.seatRepository.takeSeat).not.toHaveBeenCalled();
  });

  it("fails closed when the owner lookup throws", async () => {
    const context = makeContext({ kind: "livestream", ownerFails: true });

    const ack = await take(context, 0);

    expect(ack).toHaveBeenCalledExactlyOnceWith({ success: false, error: Errors.AUTH_CHECK_FAILED });
    expect(context.seatRepository.takeSeat).not.toHaveBeenCalled();
  });
});
