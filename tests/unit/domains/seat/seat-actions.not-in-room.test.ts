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
vi.mock("@src/shared/room-emit.js", () => ({
  emitToRoom: vi.fn(),
  broadcastToRoom: vi.fn(),
}));
// Authorization always passes, so a refusal here can only come from the room gate.
vi.mock("@src/domains/seat/seat.owner.js", () => ({
  verifyRoomOwner: vi.fn().mockResolvedValue({ allowed: true }),
  verifyRoomManager: vi.fn().mockResolvedValue({ allowed: true }),
  verifyRoomModerationTarget: vi.fn().mockResolvedValue({ allowed: true }),
}));
vi.mock("@src/domains/seat/vip.guard.js", () => ({
  isVipAntiKickProtected: vi.fn().mockResolvedValue(false),
  isVipAntiMuteProtected: vi.fn().mockResolvedValue(false),
}));
vi.mock("@src/domains/lucky-number/index.js", () => ({
  dropLuckyNumberPick: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@src/domains/audio-player/audio-player.handler.js", () => ({
  releaseMusicPlayerForUser: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@src/shared/producer-cleanup.js", () => ({
  closeAllUserProducers: vi.fn(),
}));

import { leaveSeatHandler } from "@src/domains/seat/handlers/leave-seat.handler.js";
import { assignSeatHandler } from "@src/domains/seat/handlers/assign-seat.handler.js";
import { removeSeatHandler } from "@src/domains/seat/handlers/remove-seat.handler.js";
import { muteSeatHandler } from "@src/domains/seat/handlers/mute-seat.handler.js";
import { unmuteSeatHandler } from "@src/domains/seat/handlers/unmute-seat.handler.js";
import { lockSeatHandler } from "@src/domains/seat/handlers/lock-seat.handler.js";
import { unlockSeatHandler } from "@src/domains/seat/handlers/unlock-seat.handler.js";
import { inviteSeatHandler } from "@src/domains/seat/handlers/invite-seat.handler.js";
import {
  inviteAcceptHandler,
  inviteDeclineHandler,
} from "@src/domains/seat/handlers/invite-response.handler.js";
import { seatReactionHandler } from "@src/domains/seat/handlers/seat-reaction.handler.js";
import { registerSeatHandlers } from "@src/domains/seat/seat.handler.js";
import { emitToRoom, broadcastToRoom } from "@src/shared/room-emit.js";
import {
  verifyRoomOwner,
  verifyRoomManager,
  verifyRoomModerationTarget,
} from "@src/domains/seat/seat.owner.js";
import { Errors } from "@src/shared/errors.js";
import { metrics } from "@src/infrastructure/metrics.js";

const ROOM = "room-1";
const CALLER_ID = 42;
const TARGET_ID = 7;

function makeContext() {
  const invite = { targetUserId: String(CALLER_ID), invitedBy: "1" };
  return {
    seatRepository: {
      takeSeat: vi.fn().mockResolvedValue({ success: true }),
      leaveSeat: vi.fn().mockResolvedValue({ success: true, seatIndex: 3 }),
      assignSeat: vi.fn().mockResolvedValue({ success: true }),
      removeSeat: vi.fn().mockResolvedValue({ success: true, seatIndex: 3 }),
      getUserSeat: vi.fn().mockResolvedValue(3),
      setMute: vi.fn().mockResolvedValue(true),
      getSeatOccupant: vi.fn().mockResolvedValue(null),
      lockSeat: vi.fn().mockResolvedValue({ success: true, kicked: null }),
      unlockSeat: vi.fn().mockResolvedValue({ success: true }),
      getInvite: vi.fn().mockResolvedValue(invite),
      getInviteByUser: vi.fn().mockResolvedValue({ invite, seatIndex: 3 }),
      createInvite: vi.fn().mockResolvedValue(true),
      deleteInvite: vi.fn().mockResolvedValue(undefined),
    },
    roomManager: {
      state: { get: vi.fn().mockResolvedValue({ seatCount: 15 }) },
      getRoom: vi.fn().mockReturnValue(null),
    },
    clientManager: { getClientsInRoom: vi.fn().mockReturnValue([]) },
    userSocketRepository: { getSocketIds: vi.fn().mockResolvedValue([]) },
    rateLimiter: { isAllowed: vi.fn().mockResolvedValue(true) },
    laravelClient: {
      getRoomData: vi.fn(),
      canManageRoom: vi.fn(),
      getMemberRole: vi.fn(),
    },
    broadcastController: { onSpeakerChange: vi.fn() },
    autoCloseService: { recordActivity: vi.fn().mockResolvedValue(undefined) },
    io: { to: vi.fn(() => ({ emit: vi.fn() })) },
    redis: {},
    cascadeRelay: null,
  };
}

type Context = ReturnType<typeof makeContext>;

function makeSocket(rooms: string[]) {
  return {
    id: "socket-1",
    data: { user: { id: CALLER_ID } },
    rooms: new Set(rooms),
    nsp: {},
    to: vi.fn(() => ({ emit: vi.fn() })),
  };
}

type HandlerFactory = (socket: never, context: never) => (payload: unknown, ack: unknown) => Promise<void>;

interface Case {
  event: string;
  handler: HandlerFactory;
  payload: Record<string, unknown>;
  // Shapes the repository so the in-room control reaches success.
  arrange?: (context: Context) => void;
}

const cases: Case[] = [
  { event: "seat:leave", handler: leaveSeatHandler, payload: { roomId: ROOM } },
  {
    event: "seat:assign",
    handler: assignSeatHandler,
    payload: { roomId: ROOM, userId: TARGET_ID, seatIndex: 3 },
  },
  {
    event: "seat:remove",
    handler: removeSeatHandler,
    payload: { roomId: ROOM, userId: TARGET_ID },
  },
  {
    event: "seat:mute",
    handler: muteSeatHandler,
    payload: { roomId: ROOM, userId: TARGET_ID },
  },
  {
    event: "seat:unmute",
    handler: unmuteSeatHandler,
    payload: { roomId: ROOM, userId: TARGET_ID },
  },
  {
    event: "seat:lock",
    handler: lockSeatHandler,
    payload: { roomId: ROOM, seatIndex: 3 },
  },
  {
    event: "seat:unlock",
    handler: unlockSeatHandler,
    payload: { roomId: ROOM, seatIndex: 3 },
  },
  {
    event: "seat:invite",
    handler: inviteSeatHandler,
    payload: { roomId: ROOM, userId: TARGET_ID, seatIndex: 3 },
    arrange: (context) => {
      context.seatRepository.getUserSeat.mockResolvedValue(null);
      context.seatRepository.getInvite.mockResolvedValue(null);
    },
  },
  {
    event: "seat:invite:accept",
    handler: inviteAcceptHandler,
    payload: { roomId: ROOM, seatIndex: 3 },
  },
  {
    event: "seat:invite:decline",
    handler: inviteDeclineHandler,
    payload: { roomId: ROOM, seatIndex: 3 },
  },
  {
    event: "seat:reaction",
    handler: seatReactionHandler,
    payload: { roomId: ROOM, code: "1f602" },
  },
];

async function run(c: Case, rooms: string[]) {
  const context = makeContext();
  c.arrange?.(context);
  const ack = vi.fn();
  await c.handler(makeSocket(rooms) as never, context as never)(c.payload, ack);
  return { context, ack };
}

describe("seat actions from a socket that never joined the room", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(cases)("control: $event succeeds for a socket in the room", async (c) => {
    const { ack } = await run(c, [ROOM]);

    expect(ack).toHaveBeenCalledWith({ success: true });
    expect(metrics.seatRoomGateRejections.inc).not.toHaveBeenCalled();
  });

  it.each(cases)("$event is refused with NOT_IN_ROOM and touches nothing", async (c) => {
    const { context, ack } = await run(c, ["some-other-room"]);

    expect(ack).toHaveBeenCalledWith({ success: false, error: Errors.NOT_IN_ROOM });
    expect(metrics.seatRoomGateRejections.inc).toHaveBeenCalledExactlyOnceWith({ event: c.event });
    for (const method of Object.values(context.seatRepository)) {
      expect(method).not.toHaveBeenCalled();
    }
    expect(emitToRoom).not.toHaveBeenCalled();
    expect(broadcastToRoom).not.toHaveBeenCalled();
    expect(context.io.to).not.toHaveBeenCalled();
    expect(context.rateLimiter.isAllowed).not.toHaveBeenCalled();
    expect(verifyRoomOwner).not.toHaveBeenCalled();
    expect(verifyRoomManager).not.toHaveBeenCalled();
    expect(verifyRoomModerationTarget).not.toHaveBeenCalled();
  });

  it("every registered seat event has a not-in-room case", () => {
    const registered: string[] = [];
    const socket = { ...makeSocket([]), on: (event: string) => registered.push(event) };

    registerSeatHandlers(socket as never, makeContext() as never);

    // seat:take carries its own not-in-room test.
    const covered = new Set([...cases.map((c) => c.event), "seat:take"]);
    expect(registered.filter((event) => !covered.has(event))).toEqual([]);
  });
});
