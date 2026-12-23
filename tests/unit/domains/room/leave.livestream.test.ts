import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@src/config/index.js", () => ({
  config: {
    AWS_REGION: "test-region",
    PUBLIC_IP: null,
    MEDIASOUP_ANNOUNCED_IP: null,
    PORT: 3030,
    VIDEO_PLAYER_ENABLED: false,
    SEAT_RETENTION_GRACE_MS: 120_000,
  },
}));
vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@src/domains/lucky-number/index.js", () => ({
  dropLuckyNumberPick: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@src/domains/video-player/index.js", () => ({
  releaseVideoPlayerForUser: vi.fn().mockResolvedValue(false),
}));

import { finalizeLeave } from "@src/domains/room/leave-finalizer.js";
import { ejectRoomMember } from "@src/domains/room/ejectRoomMember.js";
import { PresenceTracker } from "@src/domains/room/presence-tracker.js";
import type { AppContext } from "@src/context.js";
import type { Server } from "socket.io";
import type { RoomStateRepository } from "@src/domains/room/roomState.js";

const ROOM = "room-1";
const HOST_ID = 7;
const VIEWER_ID = 100;

type Kind = "audio" | "livestream";

/** A Room still holding `size` members after the leaver goes. */
function finalizeHarness(kind: Kind, size: number, leaverId: number) {
  const members = new Set(Array.from({ length: size }, (_, i) => `sock-${i}`));
  const io = {
    in: () => ({
      fetchSockets: async () => [...members].map((id) => ({ id })),
      local: { fetchSockets: async () => [...members].map((id) => ({ id })) },
    }),
  } as unknown as Server;
  const state = {
    reconcileParticipantCount: vi.fn(async (_r: string, count: number) => count),
  } as unknown as RoomStateRepository;
  const emit = vi.fn();
  const livestreamHostOf = vi.fn(() => String(HOST_ID));

  const context = {
    roomManager: {
      isClaimReleased: () => false,
      getRoom: () => ({ kind, getTransport: () => undefined }),
      livestreamHostOf,
    },
    clientManager: {
      getClient: () => ({ transports: new Map() }),
      clearClientRoom: vi.fn(),
      getSocketIdsByUserInRoom: () => ["sock-leaver"],
    },
    seatRepository: {
      leaveSeat: vi.fn(async () => ({ success: false })),
      reserveSeat: vi.fn(async () => []),
    },
    autoCloseService: { recordActivity: vi.fn(async () => {}) },
    userRoomRepository: { clearUserRoom: vi.fn(async () => {}) },
    presenceTracker: new PresenceTracker(io, state),
    statusCoalescer: { submit: vi.fn() },
    cascadeRelay: null,
    redis: {},
  } as unknown as AppContext;

  const socket = {
    id: "sock-leaver",
    data: { user: { id: leaverId } },
    nsp: { sockets: new Map() },
    to: () => ({ emit }),
    leave: vi.fn(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;

  return { context, socket, emit, livestreamHostOf };
}

function ejectDeps(kind: Kind, targetUserId: number, size = 10) {
  const roomEmit = vi.fn();
  const target = { id: "sock-target", data: { user: { id: targetUserId } }, leave: vi.fn() };
  const others = Array.from({ length: size }, (_, i) => ({
    id: `sock-${i}`,
    data: { user: { id: 1000 + i } },
    leave: vi.fn(),
  }));
  const deps = {
    io: {
      to: vi.fn(() => ({ emit: roomEmit })),
      in: vi.fn(() => ({ fetchSockets: vi.fn().mockResolvedValue([target, ...others]) })),
    },
    seatRepository: { leaveSeat: vi.fn().mockResolvedValue({ success: false }) },
    clientManager: { getClient: vi.fn().mockReturnValue(undefined), clearClientRoom: vi.fn() },
    roomStateRepo: { adjustParticipantCount: vi.fn().mockResolvedValue(0) },
    statusCoalescer: { submit: vi.fn() },
    userRoomRepository: { clearUserRoom: vi.fn().mockResolvedValue(undefined) },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    redis: {
      get: vi.fn().mockResolvedValue(null),
      eval: vi.fn().mockResolvedValue(["denied", ""]),
    },
    cascadeRelay: null,
    getRoom: vi.fn().mockReturnValue({ kind, getProducer: () => undefined }),
    livestreamHostOf: vi.fn(() => String(HOST_ID)),
  };
  return { deps, roomEmit, target };
}

function userLeftCalls(emit: ReturnType<typeof vi.fn>) {
  return emit.mock.calls.filter((c) => c[0] === "room:userLeft");
}

describe("leave in a Livestream Room — cost stays flat", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([10, 2000])(
    "with %i Viewers left in: a Viewer's leave sends no room:userLeft",
    async (size) => {
      const h = finalizeHarness("livestream", size, VIEWER_ID);
      await finalizeLeave(h.socket, h.context, ROOM, { viaDisconnect: false });

      expect(userLeftCalls(h.emit)).toHaveLength(0);
    },
  );

  it.each([10, 2000])(
    "with %i Viewers left in: the Host's leave still goes out",
    async (size) => {
      const h = finalizeHarness("livestream", size, HOST_ID);
      await finalizeLeave(h.socket, h.context, ROOM, { viaDisconnect: false });

      expect(userLeftCalls(h.emit)).toEqual([["room:userLeft", { userId: HOST_ID }]]);
    },
  );

  it.each([10, 2000])(
    "with %i Viewers left in: an ejected Viewer is not announced, an ejected Host is",
    async (size) => {
      const viewer = ejectDeps("livestream", VIEWER_ID, size);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await ejectRoomMember(viewer.deps as any, ROOM, VIEWER_ID);
      expect(userLeftCalls(viewer.roomEmit)).toHaveLength(0);

      const host = ejectDeps("livestream", HOST_ID, size);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await ejectRoomMember(host.deps as any, ROOM, HOST_ID);
      expect(userLeftCalls(host.roomEmit)).toEqual([["room:userLeft", { userId: HOST_ID }]]);
    },
  );
});

describe("leave in an Audio Room — unchanged", () => {
  beforeEach(() => vi.clearAllMocks());

  it("every leave is announced and the Host lookup is never read", async () => {
    const h = finalizeHarness("audio", 10, VIEWER_ID);
    await finalizeLeave(h.socket, h.context, ROOM, { viaDisconnect: false });

    expect(userLeftCalls(h.emit)).toEqual([["room:userLeft", { userId: VIEWER_ID }]]);
    expect(h.livestreamHostOf).not.toHaveBeenCalled();
  });

  it("every eject is announced and the Host lookup is never read", async () => {
    const { deps, roomEmit } = ejectDeps("audio", VIEWER_ID);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await ejectRoomMember(deps as any, ROOM, VIEWER_ID);

    expect(userLeftCalls(roomEmit)).toEqual([["room:userLeft", { userId: VIEWER_ID }]]);
    expect(deps.livestreamHostOf).not.toHaveBeenCalled();
  });
});
