import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock config + logger BEFORE importing the handler — `src/config` validates
// env via Zod at module load and `process.env` is empty in CI.
// room-video-player/03: flag on, so the "seat lock never ends the Room Video"
// test below proves the absence with the feature live. Nothing else here reads it.
vi.mock("@src/config/index.js", () => ({ config: { VIDEO_PLAYER_ENABLED: true } }));
vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@src/infrastructure/metrics.js", () => ({
  metrics: {
    eventsTotal: { inc: vi.fn() },
    eventLatency: { observe: vi.fn() },
  },
}));

// F-45: seat:lock must not close a producer that no longer belongs to the
// kicked user. A rapid disconnect→reconnect→produce (or mute/unmute) can
// replace `client.producers.get("mic")` with a brand-new producer; without
// the ownership guard the lock handler would close that new producer.
//
// dj-talk-over/02: seat:lock now closes EVERY producer the kicked user
// holds (mic + music) and releases the room's music mutex + broadcasts
// stop if the kicked user held it.

vi.mock("@src/domains/seat/seat.owner.js", () => ({
  verifyRoomManager: vi.fn().mockResolvedValue({ allowed: true }),
  verifyRoomModerationTarget: vi.fn().mockResolvedValue({ allowed: true }),
}));

vi.mock("@src/shared/room-emit.js", () => ({
  broadcastToRoom: vi.fn(),
}));

import { lockSeatHandler } from "@src/domains/seat/handlers/lock-seat.handler.js";
import { broadcastToRoom } from "@src/shared/room-emit.js";
import {
  verifyRoomManager,
  verifyRoomModerationTarget,
} from "@src/domains/seat/seat.owner.js";

function makeProducer(userId: number) {
  return {
    id: `prod-${userId}`,
    closed: false,
    close: vi.fn(),
    appData: { userId },
  };
}

/**
 * music-dj-queue/04: release runs RELEASE_AND_GRANT_LUA (get+del → eval).
 * Emulate its contract against a single mutex holder (queue empty → head '').
 */
function makeMusicRedis(currentPlayer: string | null) {
  return {
    get: vi.fn().mockResolvedValue(currentPlayer),
    del: vi.fn().mockResolvedValue(1),
    eval: vi.fn(async (_script: string, numKeys: number, ...rest: string[]) => {
      const releasing = rest[numKeys]; // first ARGV after the KEYS
      if (currentPlayer !== null && String(currentPlayer) === String(releasing)) {
        return ["released", ""];
      }
      return ["denied", currentPlayer ?? ""];
    }),
  };
}

function makeContext(
  kickedUserId: number,
  producerUserId: number,
  opts: { currentMusicPlayer?: string | null } = {},
) {
  const producer = makeProducer(producerUserId);
  const room = { getProducer: vi.fn().mockReturnValue(producer) };
  const kickedClient = {
    userId: kickedUserId,
    producers: new Map<string, string>([["mic", producer.id]]),
    isSpeaker: true,
  };
  const redis = makeMusicRedis(opts.currentMusicPlayer ?? null);
  const io = { to: vi.fn(), on: vi.fn() };
  const context = {
    seatRepository: {
      // Read before the lock so the rank gate knows who is about to be evicted.
      getSeatOccupant: vi.fn().mockResolvedValue(String(kickedUserId)),
      lockSeat: vi.fn().mockResolvedValue({
        success: true,
        kicked: String(kickedUserId),
      }),
    },
    clientManager: {
      getClientsInRoom: vi.fn().mockReturnValue([kickedClient]),
    },
    roomManager: { getRoom: vi.fn().mockReturnValue(room) },
    cascadeRelay: null,
    redis,
    io,
  };
  const socket = {
    data: { user: { id: 99 } },
    rooms: new Set(["room-1"]),
    nsp: {},
  };
  return { producer, kickedClient, context, socket, redis, io };
}

describe("seat:lock — producer ownership (F-45)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("closes the audio producer when it still belongs to the kicked user", async () => {
    const { producer, context, socket } = makeContext(7, 7);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fn = lockSeatHandler(socket as any, context as any);
    await fn({ roomId: "room-1", seatIndex: 0 });
    expect(producer.close).toHaveBeenCalledTimes(1);
  });

  it("SKIPS the close when the producer's appData.userId no longer matches", async () => {
    const { producer, context, socket } = makeContext(7, 42); // mismatch
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fn = lockSeatHandler(socket as any, context as any);
    await fn({ roomId: "room-1", seatIndex: 0 });
    expect(producer.close).not.toHaveBeenCalled();
  });

  // dj-talk-over/02: seat-lock now closes ALL producers the kicked user
  // holds — mic AND music — instead of mic only.
  it("closes BOTH the mic and a concurrent music producer", async () => {
    const micProducer = makeProducer(7);
    const musicProducer = { ...makeProducer(7), close: vi.fn() };
    const room = {
      getProducer: vi.fn((id: string) => (id === micProducer.id ? micProducer : musicProducer)),
    };
    const kickedClient = {
      userId: 7,
      producers: new Map<string, string>([
        ["mic", micProducer.id],
        ["music", "prod-music-7"],
      ]),
      isSpeaker: true,
    };
    const redis = makeMusicRedis(null);
    const io = { to: vi.fn(), on: vi.fn() };
    const context = {
      seatRepository: {
        getSeatOccupant: vi.fn().mockResolvedValue("7"),
        lockSeat: vi.fn().mockResolvedValue({ success: true, kicked: "7" }),
      },
      clientManager: { getClientsInRoom: vi.fn().mockReturnValue([kickedClient]) },
      roomManager: { getRoom: vi.fn().mockReturnValue(room) },
      cascadeRelay: null,
      redis,
      io,
    };
    const socket = { data: { user: { id: 99 } }, rooms: new Set(["room-1"]), nsp: {} };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fn = lockSeatHandler(socket as any, context as any);
    await fn({ roomId: "room-1", seatIndex: 0 });

    expect(micProducer.close).toHaveBeenCalledTimes(1);
    expect(musicProducer.close).toHaveBeenCalledTimes(1);
    expect(kickedClient.producers.size).toBe(0);
    expect(kickedClient.isSpeaker).toBe(false);
  });

  it("closes the producers of EVERY client the kicked user has in the Room", async () => {
    const { producer, kickedClient, context, socket } = makeContext(7, 7);
    const second = { ...makeProducer(7), id: "prod-7-tablet", close: vi.fn() };
    const tablet = {
      userId: 7,
      producers: new Map<string, string>([["mic", second.id]]),
      isSpeaker: true,
    };
    const bystander = {
      userId: 8,
      producers: new Map<string, string>([["mic", "prod-8"]]),
      isSpeaker: true,
    };
    context.clientManager.getClientsInRoom.mockReturnValue([kickedClient, bystander, tablet]);
    context.roomManager.getRoom.mockReturnValue({
      getProducer: vi.fn((id: string) => (id === second.id ? second : producer)),
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await lockSeatHandler(socket as any, context as any)({ roomId: "room-1", seatIndex: 0 });

    expect(producer.close).toHaveBeenCalledTimes(1);
    expect(second.close).toHaveBeenCalledTimes(1);
    expect(tablet.isSpeaker).toBe(false);
    expect(bystander.producers.get("mic")).toBe("prod-8");
    expect(vi.mocked(broadcastToRoom).mock.calls.map((c) => c[2])).toEqual([
      "seat:cleared",
      "seat:locked",
    ]);
  });

  it("releases the room's music mutex + broadcasts stop when the kicked user held it", async () => {
    const { context, socket, redis, io } = makeContext(7, 7, { currentMusicPlayer: "7" });
    const emitMock = vi.fn();
    io.to.mockReturnValue({ emit: emitMock });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fn = lockSeatHandler(socket as any, context as any);
    await fn({ roomId: "room-1", seatIndex: 0 });

    // music-dj-queue/04: release runs RELEASE_AND_GRANT_LUA (the DELs are in Lua).
    expect(redis.eval).toHaveBeenCalledWith(
      expect.any(String),
      3,
      "room:room-1:musicPlayer",
      "room:room-1:musicState",
      "room:room-1:musicQueue",
      "7",
      "15",
    );
  });

  it("leaves the music mutex untouched when the kicked user did NOT hold it", async () => {
    const { context, socket, redis } = makeContext(7, 7, { currentMusicPlayer: "42" });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fn = lockSeatHandler(socket as any, context as any);
    await fn({ roomId: "room-1", seatIndex: 0 });

    expect(redis.del).not.toHaveBeenCalled();
  });
});

/**
 * Locking an occupied seat EVICTS the occupant, which makes it a back door
 * around remove-seat (owner-only). Without a rank check on the occupant an
 * admin could lock the room owner off the mic — the same hole that let an
 * admin mute the owner.
 */
describe("seat:lock — occupant rank gate", () => {
  beforeEach(() => vi.clearAllMocks());

  it("rank-gates on the seat's occupant when the seat is taken", async () => {
    const { context, socket } = makeContext(7, 7);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fn = lockSeatHandler(socket as any, context as any);
    await fn({ roomId: "room-1", seatIndex: 0 });

    expect(verifyRoomModerationTarget).toHaveBeenCalledWith("room-1", "99", "7", context);
    expect(verifyRoomManager).not.toHaveBeenCalled();
  });

  it("refuses the lock — and never evicts — when the occupant outranks the requester", async () => {
    const { context, socket } = makeContext(7, 7);
    vi.mocked(verifyRoomModerationTarget).mockResolvedValueOnce({
      allowed: false,
      error: "Not authorized",
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fn = lockSeatHandler(socket as any, context as any);
    const cb = vi.fn();
    await fn({ roomId: "room-1", seatIndex: 0 }, cb);

    expect(cb).toHaveBeenCalledWith({ success: false, error: "Not authorized" });
    expect(context.seatRepository.lockSeat).not.toHaveBeenCalled();
  });

  it("stays on the permissive tier for an EMPTY seat — locking nobody has no victim", async () => {
    const { context, socket } = makeContext(7, 7);
    context.seatRepository.getSeatOccupant.mockResolvedValueOnce(null);
    context.seatRepository.lockSeat.mockResolvedValueOnce({ success: true, kicked: null });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fn = lockSeatHandler(socket as any, context as any);
    const cb = vi.fn();
    await fn({ roomId: "room-1", seatIndex: 0 }, cb);

    expect(cb).toHaveBeenCalledWith({ success: true });
    expect(verifyRoomManager).toHaveBeenCalledWith("room-1", "99", context);
    expect(verifyRoomModerationTarget).not.toHaveBeenCalled();
  });
});

describe("seat:lock — never ends the Room Video (room-video-player/03)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("locking the Controller's seat leaves both video keys untouched", async () => {
    const { context, socket, redis } = makeContext(7, 7);
    redis.get.mockImplementation(async (key: string) => (key.endsWith(":videoPlayer") ? "7" : null));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fn = lockSeatHandler(socket as any, context as any);
    await fn({ roomId: "room-1", seatIndex: 0 });

    const calls = [...redis.get.mock.calls, ...redis.del.mock.calls, ...redis.eval.mock.calls];
    expect(calls.flat().some((arg) => /:video(Player|State)$/.test(String(arg)))).toBe(false);
  });
});
