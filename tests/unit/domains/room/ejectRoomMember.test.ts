/**
 * dj-talk-over/02: kick (ADR 0017's ejectRoomMember, driven by the
 * room.member_removed fanout) must close EVERY producer the ejected user
 * holds (mic + music) and release the room's music mutex + broadcast stop
 * if they held it — a kicked DJ's music must die with them. Kicking a
 * non-DJ must never touch the room's music.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const mockConfig = vi.hoisted(() => ({
  AWS_REGION: "test-region",
  PUBLIC_IP: null,
  MEDIASOUP_ANNOUNCED_IP: null,
  PORT: 3030,
  VIDEO_PLAYER_ENABLED: false,
}));
vi.mock("@src/config/index.js", () => ({ config: mockConfig }));

// room-video-player/03: the video release itself is covered by the video-player
// handler tests; here only "does a kick release the Controller's video" matters.
const releaseVideoMock = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock("@src/domains/video-player/index.js", () => ({
  releaseVideoPlayerForUser: (...args: unknown[]) => releaseVideoMock(...args),
}));
vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { ejectRoomMember } from "@src/domains/room/ejectRoomMember.js";

function makeProducer(userId: number) {
  return { closed: false, appData: { userId }, close: vi.fn() };
}

function makeLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function makeIo(targetSocket: any) {
  const roomEmit = vi.fn();
  return {
    to: vi.fn(() => ({ emit: roomEmit })),
    in: vi.fn(() => ({ fetchSockets: vi.fn().mockResolvedValue([targetSocket]) })),
    roomEmit,
  } as any;
}

/**
 * music-dj-queue/04: release runs RELEASE_AND_GRANT_LUA (get+del → eval).
 * Emulate its contract against a single mutex holder (queue empty here → head '').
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
  } as any;
}

function makeTargetSocket(userId: number) {
  return {
    id: "sock-target",
    data: { user: { id: userId } },
    leave: vi.fn(),
  };
}

describe("ejectRoomMember — producer + music cleanup (dj-talk-over/02)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("closes ALL the ejected user's producers (mic + music)", async () => {
    const userId = 42;
    const micProducer = makeProducer(userId);
    const musicProducer = makeProducer(userId);
    const localClient = {
      userId,
      roomId: "room-1",
      producers: new Map([
        ["mic", "prod-mic"],
        ["music", "prod-music"],
      ]),
      isSpeaker: true,
    };
    const targetSocket = makeTargetSocket(userId);
    const io = makeIo(targetSocket);
    const room = {
      getProducer: vi.fn((id: string) => (id === "prod-mic" ? micProducer : musicProducer)),
    };

    const deps = {
      io,
      seatRepository: { leaveSeat: vi.fn().mockResolvedValue({ success: false }) },
      clientManager: {
        getClient: vi.fn().mockReturnValue(localClient),
        clearClientRoom: vi.fn(),
      },
      roomStateRepo: { adjustParticipantCount: vi.fn().mockResolvedValue(0) },
      statusCoalescer: { submit: vi.fn() },
      userRoomRepository: { clearUserRoom: vi.fn().mockResolvedValue(undefined) },
      logger: makeLogger(),
      redis: makeMusicRedis(null),
      cascadeRelay: null,
      getRoom: vi.fn().mockReturnValue(room),
    };

    await ejectRoomMember(deps as any, "room-1", userId);

    expect(micProducer.close).toHaveBeenCalledTimes(1);
    expect(musicProducer.close).toHaveBeenCalledTimes(1);
    expect(localClient.producers.size).toBe(0);
  });

  it("releases the music mutex + broadcasts stop when the ejected user held it", async () => {
    const userId = 42;
    const targetSocket = makeTargetSocket(userId);
    const io = makeIo(targetSocket);
    const redis = makeMusicRedis(String(userId));

    const deps = {
      io,
      seatRepository: { leaveSeat: vi.fn().mockResolvedValue({ success: false }) },
      clientManager: { getClient: vi.fn().mockReturnValue(undefined), clearClientRoom: vi.fn() },
      roomStateRepo: { adjustParticipantCount: vi.fn().mockResolvedValue(0) },
      statusCoalescer: { submit: vi.fn() },
      userRoomRepository: { clearUserRoom: vi.fn().mockResolvedValue(undefined) },
      logger: makeLogger(),
      redis,
      cascadeRelay: null,
      getRoom: vi.fn(),
    };

    await ejectRoomMember(deps as any, "room-1", userId);

    // music-dj-queue/04: release runs RELEASE_AND_GRANT_LUA (the DELs are in Lua).
    expect(redis.eval).toHaveBeenCalledWith(
      expect.any(String),
      3,
      "room:room-1:musicPlayer",
      "room:room-1:musicState",
      "room:room-1:musicQueue",
      String(userId),
      "15",
    );
    expect(io.roomEmit).toHaveBeenCalledWith(
      "audioPlayer:stateChanged",
      expect.objectContaining({ state: "stopped", userId }),
    );
  });

  it("does NOT touch the music mutex when the ejected user was not the current DJ", async () => {
    const userId = 42;
    const targetSocket = makeTargetSocket(userId);
    const io = makeIo(targetSocket);
    const redis = makeMusicRedis("999");

    const deps = {
      io,
      seatRepository: { leaveSeat: vi.fn().mockResolvedValue({ success: false }) },
      clientManager: { getClient: vi.fn().mockReturnValue(undefined), clearClientRoom: vi.fn() },
      roomStateRepo: { adjustParticipantCount: vi.fn().mockResolvedValue(0) },
      statusCoalescer: { submit: vi.fn() },
      userRoomRepository: { clearUserRoom: vi.fn().mockResolvedValue(undefined) },
      logger: makeLogger(),
      redis,
      cascadeRelay: null,
      getRoom: vi.fn(),
    };

    await ejectRoomMember(deps as any, "room-1", userId);

    expect(redis.del).not.toHaveBeenCalled();
    expect(io.roomEmit).not.toHaveBeenCalledWith(
      "audioPlayer:stateChanged",
      expect.anything(),
    );
  });

  it("no-ops the producer/music cleanup when media deps are unset (back-compat)", async () => {
    const userId = 42;
    const targetSocket = makeTargetSocket(userId);
    const io = makeIo(targetSocket);

    const deps = {
      io,
      seatRepository: { leaveSeat: vi.fn().mockResolvedValue({ success: false }) },
      clientManager: { getClient: vi.fn().mockReturnValue(undefined), clearClientRoom: vi.fn() },
      roomStateRepo: { adjustParticipantCount: vi.fn().mockResolvedValue(0) },
      statusCoalescer: { submit: vi.fn() },
      userRoomRepository: { clearUserRoom: vi.fn().mockResolvedValue(undefined) },
      logger: makeLogger(),
      // redis/cascadeRelay/getRoom all omitted
    };

    await expect(ejectRoomMember(deps as any, "room-1", userId)).resolves.not.toThrow();
  });
});

describe("ejectRoomMember — Room Video release (room-video-player/03)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.VIDEO_PLAYER_ENABLED = false;
  });

  function deps(userId: number) {
    const io = makeIo(makeTargetSocket(userId));
    return {
      io,
      seatRepository: { leaveSeat: vi.fn().mockResolvedValue({ success: false }) },
      clientManager: { getClient: vi.fn().mockReturnValue(undefined), clearClientRoom: vi.fn() },
      roomStateRepo: { adjustParticipantCount: vi.fn().mockResolvedValue(0) },
      statusCoalescer: { submit: vi.fn() },
      userRoomRepository: { clearUserRoom: vi.fn().mockResolvedValue(undefined) },
      logger: makeLogger(),
      redis: makeMusicRedis(null),
      cascadeRelay: null,
      getRoom: vi.fn(),
    };
  }

  it("releases the kicked user's Room Video (no live-socket guard) when the flag is on", async () => {
    mockConfig.VIDEO_PLAYER_ENABLED = true;
    const d = deps(42);

    await ejectRoomMember(d as any, "room-1", 42);

    expect(releaseVideoMock).toHaveBeenCalledWith(d.redis, d.io, "room-1", 42, null);
  });

  it("never touches video when the flag is absent", async () => {
    await ejectRoomMember(deps(42) as any, "room-1", 42);
    expect(releaseVideoMock).not.toHaveBeenCalled();
  });
});

describe("ejectRoomMember — which sockets it touches", () => {
  const userId = 42;

  function deps(client: Record<string, unknown> | undefined) {
    const io = makeIo(makeTargetSocket(userId));
    return {
      io,
      seatRepository: { leaveSeat: vi.fn().mockResolvedValue({ success: false }) },
      clientManager: { getClient: vi.fn(() => client), clearClientRoom: vi.fn() },
      roomStateRepo: { adjustParticipantCount: vi.fn().mockResolvedValue(3) },
      statusCoalescer: { submit: vi.fn() },
      userRoomRepository: { clearUserRoom: vi.fn().mockResolvedValue(true) },
      logger: makeLogger(),
      redis: makeMusicRedis(null),
      cascadeRelay: null,
      getRoom: vi.fn(() => ({ getProducer: vi.fn() })),
    };
  }

  it("a socket that moved to another Room during the lookup keeps that Room and its producers", async () => {
    const client = { userId, roomId: "room-2", producers: new Map([["mic", "prod-new"]]), isSpeaker: true };
    const d = deps(client);

    await ejectRoomMember(d as any, "room-1", userId);

    expect(d.clientManager.clearClientRoom).not.toHaveBeenCalled();
    expect(client.producers.get("mic")).toBe("prod-new");
    expect(d.userRoomRepository.clearUserRoom).toHaveBeenCalledWith(userId, "room-1");
  });

  it("a kick still counts only the sockets of this instance", async () => {
    const d = deps(undefined);

    await ejectRoomMember(d as any, "room-1", userId);

    expect(d.io.in).toHaveBeenCalledWith("room-1");
    expect(d.roomStateRepo.adjustParticipantCount).toHaveBeenCalledWith("room-1", 0);
  });

  it("known sockets: no lookup of the Room's members, and those of other instances are counted", async () => {
    const d = deps(undefined);
    const known = { id: "far", rooms: new Set(["far", "room-1"]), leave: vi.fn() };

    await ejectRoomMember(d as any, "room-1", userId, [known]);

    expect(d.io.in).not.toHaveBeenCalled();
    expect(known.leave).toHaveBeenCalledWith("room-1");
    expect(d.roomStateRepo.adjustParticipantCount).toHaveBeenCalledWith("room-1", -1);
    // The record already names the user's new Room.
    expect(d.userRoomRepository.clearUserRoom).not.toHaveBeenCalled();
  });
});
