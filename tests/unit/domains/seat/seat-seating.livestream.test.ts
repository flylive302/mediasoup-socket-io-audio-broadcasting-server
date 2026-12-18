import { beforeEach, describe, expect, it, vi } from "vitest";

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
vi.mock("@src/shared/room-emit.js", () => ({
  emitToRoom: vi.fn(),
  broadcastToRoom: vi.fn(),
}));
vi.mock("@src/domains/seat/seat.owner.js", () => ({
  verifyRoomOwner: vi.fn().mockResolvedValue({ allowed: true }),
  verifyRoomManager: vi.fn().mockResolvedValue({ allowed: true }),
  fetchRoomOwner: vi.fn().mockResolvedValue("42"),
}));

import { assignSeatHandler } from "@src/domains/seat/handlers/assign-seat.handler.js";
import { inviteSeatHandler } from "@src/domains/seat/handlers/invite-seat.handler.js";
import { inviteAcceptHandler } from "@src/domains/seat/handlers/invite-response.handler.js";
import { verifyRoomOwner, verifyRoomManager } from "@src/domains/seat/seat.owner.js";
import { Errors } from "@src/shared/errors.js";

const ROOM = "room-1";
const HOST_ID = 42;
const OTHER_ID = 100;

type Kind = "audio" | "livestream";

function makeContext(kind: Kind) {
  return {
    roomManager: {
      getRoom: vi.fn(() => ({ kind })),
      state: { get: vi.fn().mockResolvedValue({ seatCount: 15 }) },
    },
    seatRepository: {
      assignSeat: vi.fn().mockResolvedValue({ success: true }),
      takeSeat: vi.fn().mockResolvedValue({ success: true }),
      getUserSeat: vi.fn().mockResolvedValue(null),
      getSeatOccupant: vi.fn().mockResolvedValue(null),
      getInvite: vi.fn().mockResolvedValue(null),
      getInviteByUser: vi.fn().mockResolvedValue(null),
      createInvite: vi.fn().mockResolvedValue(true),
      deleteInvite: vi.fn().mockResolvedValue(undefined),
      unlockSeat: vi.fn().mockResolvedValue({ success: false }),
    },
    cascadeRelay: null,
  };
}

function socketOf(userId: number) {
  return { data: { user: { id: userId } }, rooms: new Set([ROOM]), nsp: {} };
}

type Ctx = ReturnType<typeof makeContext>;

const cases = [
  {
    name: "seat:assign",
    run: (ctx: Ctx, ack: () => void) =>
      assignSeatHandler(socketOf(HOST_ID) as never, ctx as never)(
        { roomId: ROOM, userId: OTHER_ID, seatIndex: 0 },
        ack,
      ),
    reachedPastGate: (ctx: Ctx) => vi.mocked(verifyRoomOwner).mock.calls.length > 0,
    wroteSeat: (ctx: Ctx) => ctx.seatRepository.assignSeat.mock.calls.length > 0,
  },
  {
    name: "seat:invite",
    run: (ctx: Ctx, ack: () => void) =>
      inviteSeatHandler(socketOf(HOST_ID) as never, ctx as never)(
        { roomId: ROOM, userId: OTHER_ID, seatIndex: 0 },
        ack,
      ),
    reachedPastGate: (ctx: Ctx) => vi.mocked(verifyRoomManager).mock.calls.length > 0,
    wroteSeat: (ctx: Ctx) => ctx.seatRepository.createInvite.mock.calls.length > 0,
  },
  {
    name: "seat:invite:accept",
    run: (ctx: Ctx, ack: () => void) =>
      inviteAcceptHandler(socketOf(OTHER_ID) as never, ctx as never)({ roomId: ROOM }, ack),
    reachedPastGate: (ctx: Ctx) => ctx.seatRepository.getInviteByUser.mock.calls.length > 0,
    wroteSeat: (ctx: Ctx) => ctx.seatRepository.takeSeat.mock.calls.length > 0,
  },
];

describe("seating someone else in a Livestream Room", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(cases)("$name is refused not_host and writes nothing", async (c) => {
    const ctx = makeContext("livestream");
    const ack = vi.fn();

    await c.run(ctx, ack);

    expect(ack).toHaveBeenCalledExactlyOnceWith({ success: false, error: Errors.NOT_HOST });
    expect(c.reachedPastGate(ctx)).toBe(false);
    expect(c.wroteSeat(ctx)).toBe(false);
  });
});

describe("seating someone else in an Audio Room — unchanged", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(cases)("$name goes past the Livestream gate", async (c) => {
    const ctx = makeContext("audio");
    const ack = vi.fn();

    await c.run(ctx, ack);

    expect(ack).not.toHaveBeenCalledWith({ success: false, error: Errors.NOT_HOST });
    expect(c.reachedPastGate(ctx)).toBe(true);
  });

  it("seat:assign and seat:invite still write in an Audio Room", async () => {
    const ctx = makeContext("audio");

    await cases[0]!.run(ctx, vi.fn());
    await cases[1]!.run(ctx, vi.fn());

    expect(ctx.seatRepository.assignSeat).toHaveBeenCalledExactlyOnceWith(ROOM, String(OTHER_ID), 0, 15);
    expect(ctx.seatRepository.createInvite).toHaveBeenCalledOnce();
  });
});
