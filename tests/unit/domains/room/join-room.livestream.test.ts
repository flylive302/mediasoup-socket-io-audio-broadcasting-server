import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@src/domains/gift/balanceSync.js", () => ({
  ensureWarm: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@src/shared/crypto.js", () => ({
  generateCorrelationId: () => "test-id",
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

vi.mock("@src/config/index.js", () => ({
  config: {
    INSTANCE_ID: "self",
    PUBLIC_IP: "1.2.3.4",
    PORT: 3030,
    AWS_REGION: "us-east-1",
    MEDIASOUP_ANNOUNCED_IP: null,
    SEAT_RETENTION_GRACE_MS: 120_000,
    LUCKY_NUMBER_ENABLED: false,
    VIDEO_PLAYER_ENABLED: false,
  },
}));

const emitToRoomMock = vi.fn();
vi.mock("@src/shared/room-emit.js", () => ({
  emitToRoom: (...args: unknown[]) => emitToRoomMock(...args),
}));

vi.mock("@src/domains/audio-player/index.js", () => ({
  getMusicPlayerState: vi.fn().mockResolvedValue(null),
}));

vi.mock("@src/domains/room/room-leave.js", () => ({
  performRoomLeave: vi.fn().mockResolvedValue(undefined),
}));

import { joinRoomHandler } from "@src/domains/room/handlers/join-room.handler.js";

const HOST_ID = 7;
const VIEWER_ID = 42;
const ROOM = "room-1";

function user(id: number) {
  return {
    id,
    name: `User ${id}`,
    signature: "",
    avatar: "a.jpg",
    frame_id: null,
    chat_bubble_id: null,
    entry_animation_id: null,
    data_card_id: null,
    mice_wave_id: null,
    slides_id: null,
    gender: 1,
    country: "US",
    wealth_xp: "0",
    charm_xp: "0",
    vip_level: 0,
    date_of_birth: null,
  };
}

/** A Room already holding `size` other members, on this instance and fleet-wide. */
function world(kind: "audio" | "livestream" | undefined, size: number) {
  const remoteSockets = Array.from({ length: size }, (_, i) => ({
    id: `remote-${i}`,
    data: { user: user(1000 + i) },
  }));
  const localClients = Array.from({ length: size }, (_, i) => ({
    socketId: `remote-${i}`,
    userId: 1000 + i,
    isSpeaker: false,
    producers: new Map<string, string>(),
  }));
  const fetchSockets = vi.fn().mockResolvedValue(remoteSockets);
  const cluster = {
    kind,
    router: { rtpCapabilities: { codecs: [] } },
    getSourceProducers: vi.fn().mockReturnValue([
      { producerId: "host-mic", userId: HOST_ID, kind: "audio", source: "mic" },
    ]),
    getVideoProducerIdOf: vi.fn((id: number) =>
      id === HOST_ID ? "host-video" : null,
    ),
  };
  const context = {
    io: {
      in: vi.fn().mockReturnValue({ fetchSockets }),
      sockets: { sockets: new Map() },
    },
    roomManager: {
      getRoom: vi.fn().mockReturnValue(null),
      getOrCreateRoom: vi.fn().mockResolvedValue(cluster),
      livestreamHostOf: vi.fn().mockReturnValue(String(HOST_ID)),
      state: {
        get: vi.fn().mockResolvedValue(null),
        save: vi.fn().mockResolvedValue(undefined),
        adjustParticipantCount: vi.fn().mockResolvedValue(size + 1),
      },
    },
    clientManager: {
      getClient: vi.fn().mockReturnValue(null),
      setClientRoom: vi.fn(),
      getClientsInRoom: vi.fn().mockReturnValue(localClients),
      removeClient: vi.fn(),
    },
    seatRepository: {
      getSeats: vi.fn().mockResolvedValue([
        { index: 0, userId: String(HOST_ID), muted: false, locked: false, reserved: false },
      ]),
      reclaimSeat: vi.fn().mockResolvedValue({ reclaimed: false }),
    },
    cascadeCoordinator: null,
    roomRegistry: null,
    autoCloseService: { recordActivity: vi.fn().mockResolvedValue(undefined) },
    userRoomRepository: { setUserRoom: vi.fn().mockResolvedValue(undefined) },
    laravelClient: {
      updateRoomStatus: vi.fn().mockResolvedValue(undefined),
      assertRoomPin: vi.fn().mockResolvedValue(true),
      getMemberRole: vi.fn().mockResolvedValue(null),
    },
    statusCoalescer: { submit: vi.fn() },
    redis: {},
    cascadeRelay: null,
  };
  return { context, fetchSockets };
}

async function join(kind: "audio" | "livestream" | undefined, size: number) {
  const w = world(kind, size);
  const socket = {
    id: "socket-self",
    data: { user: user(VIEWER_ID) },
    join: vi.fn(),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handler = joinRoomHandler(socket as any, w.context as any);
  const ack = await new Promise<Record<string, unknown>>((resolve) => {
    void handler({ roomId: ROOM, seatCount: 1 }, (r) =>
      resolve(r as Record<string, unknown>),
    );
  });
  // The role lookup runs on a deferred promise; let it settle before asserting it never ran.
  await new Promise((r) => setTimeout(r, 0));
  return { ack, ...w };
}

function roomUserJoinedEmits() {
  return emitToRoomMock.mock.calls.filter((c) => c[2] === "room:userJoined");
}

describe("room:join in a Livestream Room — join cost stays flat", () => {
  beforeEach(() => {
    emitToRoomMock.mockClear();
  });

  it.each([10, 2000])(
    "with %i Viewers already in: no participant list, no roster walk, no per-join broadcast",
    async (size) => {
      const { ack, context, fetchSockets } = await join("livestream", size);

      expect(ack.success).toBe(true);
      expect(fetchSockets).not.toHaveBeenCalled();
      expect(context.clientManager.getClientsInRoom).not.toHaveBeenCalled();
      expect(roomUserJoinedEmits()).toHaveLength(0);
      expect(context.laravelClient.getMemberRole).not.toHaveBeenCalled();
      expect(ack.participants).toEqual([]);
    },
  );

  it.each([10, 2000])(
    "with %i Viewers already in: the ack carries kind, viewerCount and the Host's producers",
    async (size) => {
      const { ack } = await join("livestream", size);

      expect(ack.kind).toBe("livestream");
      expect(ack.viewerCount).toBe(size + 1);
      expect(ack.host).toEqual({
        userId: String(HOST_ID),
        audioProducerId: "host-mic",
        videoProducerId: "host-video",
      });
      expect(ack.existingProducers).toEqual([
        { producerId: "host-mic", userId: HOST_ID, source: "mic" },
      ]);
    },
  );

  it("a Host who has not published yet reads as null producers", async () => {
    const w = world("livestream", 3);
    w.context.roomManager.getOrCreateRoom.mockResolvedValue({
      kind: "livestream",
      router: { rtpCapabilities: { codecs: [] } },
      getSourceProducers: vi.fn().mockReturnValue([]),
      getVideoProducerIdOf: vi.fn().mockReturnValue(null),
    });
    const socket = { id: "s", data: { user: user(VIEWER_ID) }, join: vi.fn() };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const handler = joinRoomHandler(socket as any, w.context as any);
    const ack = await new Promise<Record<string, unknown>>((resolve) => {
      void handler({ roomId: ROOM }, (r) => resolve(r as Record<string, unknown>));
    });

    expect(ack.host).toEqual({
      userId: String(HOST_ID),
      audioProducerId: null,
      videoProducerId: null,
    });
  });
});

describe("room:join in an Audio Room — ack and broadcast unchanged", () => {
  beforeEach(() => {
    emitToRoomMock.mockClear();
  });

  it.each([
    ["kind audio", "audio" as const],
    ["cluster without a kind", undefined],
  ])("%s: lists every participant, broadcasts the join, adds no Livestream key", async (_n, kind) => {
    const { ack, fetchSockets } = await join(kind, 10);

    expect(fetchSockets).toHaveBeenCalledTimes(1);
    expect(ack.participants).toHaveLength(10);
    expect(roomUserJoinedEmits()).toHaveLength(1);
    expect(ack).not.toHaveProperty("kind");
    expect(ack).not.toHaveProperty("viewerCount");
    expect(ack).not.toHaveProperty("host");
    expect(ack).not.toHaveProperty("livestream");
  });
});
