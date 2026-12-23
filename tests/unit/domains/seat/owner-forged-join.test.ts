import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The real seat owner module stays unmocked on purpose: a join must not be able
// to touch the module-level owner cache that `verifyRoomOwner` reads.

vi.mock("@src/domains/gift/balanceSync.js", () => ({
  ensureWarm: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@src/infrastructure/metrics.js", () => ({
  metrics: {
    eventsTotal: { inc: vi.fn() },
    eventLatency: { observe: vi.fn() },
    roomBlockMirror: { inc: vi.fn() },
  },
}));
const mockConfig = vi.hoisted(() => ({
  INSTANCE_ID: "self",
  PUBLIC_IP: "1.2.3.4",
  PORT: 3030,
  AWS_REGION: "us-east-1",
  MEDIASOUP_ANNOUNCED_IP: null as string | null,
  SEAT_RETENTION_GRACE_MS: 120_000,
  LUCKY_NUMBER_ENABLED: false,
  VIDEO_PLAYER_ENABLED: false,
  DEFAULT_SEAT_COUNT: 15,
  MAX_SEAT_COUNT: 30,
}));
vi.mock("@src/config/index.js", () => ({ config: mockConfig }));
vi.mock("@src/shared/room-emit.js", () => ({
  emitToRoom: vi.fn(),
  broadcastToRoom: vi.fn(),
}));
vi.mock("@src/domains/audio-player/index.js", () => ({
  getMusicPlayerState: vi.fn().mockResolvedValue(null),
}));
vi.mock("@src/domains/room/room-leave.js", () => ({
  performRoomLeave: vi.fn().mockResolvedValue(undefined),
}));

import { joinRoomHandler } from "@src/domains/room/handlers/join-room.handler.js";
import { assignSeatHandler } from "@src/domains/seat/handlers/assign-seat.handler.js";
import { clearRoomOwner, verifyRoomOwner } from "@src/domains/seat/seat.owner.js";
import { Errors } from "@src/shared/errors.js";

const ROOM = "room-1";
const REAL_OWNER_ID = 7;
const FORGER_ID = 42;

function makeForgerSocket() {
  return {
    id: "socket-forger",
    data: { user: { id: FORGER_ID, name: "Forger", vip_level: 0 } },
    join: vi.fn(),
    // The forger really joined, so the in-room gate passes and only the owner gate can refuse.
    rooms: new Set([ROOM]),
    to: vi.fn(() => ({ emit: vi.fn() })),
    nsp: {},
  };
}

function makeContext() {
  return {
    io: {
      in: vi.fn().mockReturnValue({ fetchSockets: vi.fn().mockResolvedValue([]) }),
      sockets: { sockets: new Map() },
    },
    roomManager: {
      isMovingAway: () => false,
      getRoom: vi.fn().mockReturnValue(null),
      getOrCreateRoom: vi.fn().mockResolvedValue({
        router: { rtpCapabilities: {} },
        getSourceProducers: vi.fn().mockReturnValue([]),
      }),
      state: {
        get: vi.fn().mockResolvedValue(null),
        save: vi.fn().mockResolvedValue(undefined),
        adjustParticipantCount: vi.fn().mockResolvedValue(1),
      },
    },
    clientManager: {
      getClient: vi.fn().mockReturnValue(null),
      setClientRoom: vi.fn(),
      getClientsInRoom: vi.fn().mockReturnValue([]),
    },
    seatRepository: {
      getSeats: vi.fn().mockResolvedValue([]),
      reclaimSeat: vi.fn().mockResolvedValue({ reclaimed: false }),
      assignSeat: vi.fn().mockResolvedValue({ success: true }),
    },
    cascadeCoordinator: null,
    roomRegistry: null,
    autoCloseService: { recordActivity: vi.fn().mockResolvedValue(undefined) },
    userRoomRepository: { setUserRoom: vi.fn().mockResolvedValue(undefined) },
    userSocketRepository: { getSocketIds: vi.fn().mockResolvedValue([]) },
    laravelClient: {
      updateRoomStatus: vi.fn().mockResolvedValue(undefined),
      assertRoomPin: vi.fn().mockResolvedValue(true),
      getMemberRole: vi.fn().mockResolvedValue(null),
      // Laravel is the authority: the room belongs to someone else.
      getRoomData: vi.fn().mockResolvedValue({ owner_id: REAL_OWNER_ID, max_seats: null }),
    },
    statusCoalescer: { submit: vi.fn() },
    redis: {},
    cascadeRelay: null,
  };
}

async function forgedJoin(context: ReturnType<typeof makeContext>) {
  const ack = vi.fn();
  await joinRoomHandler(makeForgerSocket() as never, context as never)(
    { roomId: ROOM, ownerId: FORGER_ID },
    ack,
  );
  expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
}

describe("room:join with a forged ownerId", () => {
  beforeEach(() => clearRoomOwner(ROOM));
  afterEach(() => clearRoomOwner(ROOM));

  it("control: without the forged join, Laravel's answer denies the forger", async () => {
    const context = makeContext();

    const result = await verifyRoomOwner(ROOM, String(FORGER_ID), context as never);

    expect(result).toEqual({ allowed: false, error: Errors.NOT_AUTHORIZED });
    expect(context.laravelClient.getRoomData).toHaveBeenCalledWith(ROOM);
  });

  it("does not make the joiner the owner", async () => {
    const context = makeContext();
    await forgedJoin(context);

    const result = await verifyRoomOwner(ROOM, String(FORGER_ID), context as never);

    expect(result).toEqual({ allowed: false, error: Errors.NOT_AUTHORIZED });
    expect(context.laravelClient.getRoomData).toHaveBeenCalledWith(ROOM);
  });

  it("does not lock the real owner out", async () => {
    const context = makeContext();
    await forgedJoin(context);

    const result = await verifyRoomOwner(ROOM, String(REAL_OWNER_ID), context as never);

    expect(result).toEqual({ allowed: true });
  });

  it("the forger's owner-only seat:assign is refused", async () => {
    const context = makeContext();
    await forgedJoin(context);
    const ack = vi.fn();

    await assignSeatHandler(makeForgerSocket() as never, context as never)(
      { roomId: ROOM, userId: 1234, seatIndex: 0 },
      ack,
    );

    expect(ack).toHaveBeenCalledWith({ success: false, error: Errors.NOT_AUTHORIZED });
    expect(context.seatRepository.assignSeat).not.toHaveBeenCalled();
  });
});
