import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@src/domains/gift/balanceSync.js", () => ({
  ensureWarm: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@src/shared/crypto.js", () => ({
  generateCorrelationId: () => "test-id",
}));

const loggerMock = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock("@src/infrastructure/logger.js", () => ({ logger: loggerMock }));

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
    LIVESTREAM_ENTRY_DEDUPE_TTL_SEC: 300,
    LIVESTREAM_ENTRY_MAX_PER_SEC: 2,
    LIVESTREAM_QUALITY_CEILING_WIFI: "high",
    LIVESTREAM_QUALITY_CEILING_CELLULAR: "low",
    LIVESTREAM_PRIVATE_VIEWER_CAP: 3,
    // Above every size used here; the tests of the limit itself lower it.
    LIVESTREAM_WEBRTC_VIEWER_LIMIT: 5000,
    LIVESTREAM_HLS_LOCK_RECHECK_MS: 30_000,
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
import { performRoomLeave } from "@src/domains/room/room-leave.js";
import { config } from "@src/config/index.js";
import { LivestreamHlsController } from "@src/domains/livestream-video/hls/livestream-hls-controller.js";
import type { LivestreamHostStatus } from "@src/domains/livestream-video/livestream-host-away.js";

const HOST_ID = 7;
const VIEWER_ID = 42;
const ROOM = "room-1";

function user(id: number, extra: Record<string, unknown> = {}) {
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
    ...extra,
  };
}

function hlsController(enabled: boolean) {
  return new LivestreamHlsController({
    enabled,
    hostInputs: () => null,
    isStoredPrivate: async () => false,
    createPackager: () => {
      throw new Error("no packager in this test");
    },
    emit: vi.fn(),
    logger: loggerMock as never,
  });
}

/** A Room already holding `size` other members, on this instance and fleet-wide. */
function world(
  kind: "audio" | "livestream" | undefined,
  size: number,
  hostStatus: LivestreamHostStatus = { hostLive: false, hostAway: null },
) {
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
    getProducer: vi.fn((id: string) =>
      id === "host-video"
        ? { rtpParameters: { encodings: [{ rid: "r0" }, { rid: "r1" }] } }
        : undefined,
    ),
  };
  const context = {
    io: {
      in: vi.fn().mockReturnValue({ fetchSockets }),
      sockets: {
        sockets: new Map(),
        adapter: { rooms: new Map([[ROOM, new Set(remoteSockets.map((s) => s.id))]]) },
      },
    },
    roomManager: {
      isMovingAway: () => false,
      getRoom: vi.fn().mockReturnValue(null),
      getOrCreateRoom: vi.fn().mockResolvedValue(cluster),
      livestreamHostOf: vi.fn().mockReturnValue(String(HOST_ID)),
      livestreamHostAway: { statusOf: () => hostStatus },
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
      getSocketIdsByUserInRoom: vi.fn().mockReturnValue([]),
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
    userSocketRepository: { getSocketIds: vi.fn().mockResolvedValue([]) },
    laravelClient: {
      updateRoomStatus: vi.fn().mockResolvedValue(undefined),
      assertRoomPin: vi.fn().mockResolvedValue(true),
      getMemberRole: vi.fn().mockResolvedValue(null),
    },
    statusCoalescer: { submit: vi.fn() },
    redis: {},
    cascadeRelay: null,
    livestreamHls: hlsController(false),
  };
  return { context, fetchSockets, cluster };
}

async function ackOf(socket: unknown, context: unknown) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handler = joinRoomHandler(socket as any, context as any);
  const ack = await new Promise<Record<string, unknown>>((resolve) => {
    void handler({ roomId: ROOM, seatCount: 1 }, (r) =>
      resolve(r as Record<string, unknown>),
    );
  });
  // The role lookup runs on a deferred promise; let it settle before asserting it never ran.
  await new Promise((r) => setTimeout(r, 0));
  return ack;
}

async function join(
  kind: "audio" | "livestream" | undefined,
  size: number,
  opts: {
    joiner?: ReturnType<typeof user>;
    redis?: unknown;
    relay?: unknown;
    hostStatus?: LivestreamHostStatus;
    /** The stored state of the Room; absent = no state. */
    state?: Record<string, unknown>;
    /** Sockets of the joiner already in this Room. */
    ownSockets?: string[];
    /** Sockets of the Host in this Room, out of the `size` others. */
    hostSockets?: string[];
    hlsViewers?: string[];
    /** Unset = the HLS tier is off. */
    hls?: LivestreamHlsController;
    /** This box only relays the Room from another one. */
    isEdge?: boolean;
    /** Runs in the middle of the join, after the places were counted. */
    midJoin?: () => void;
    /** The Room this socket is in now. */
    priorRoomId?: string;
  } = {},
) {
  const w = world(kind, size, opts.hostStatus);
  if (opts.state) w.context.roomManager.state.get.mockResolvedValue(opts.state);
  if (opts.ownSockets) {
    w.context.clientManager.getSocketIdsByUserInRoom.mockReturnValue(opts.ownSockets);
  }
  if (opts.hls) {
    w.context.livestreamHls = opts.hls;
    for (const id of opts.hlsViewers ?? []) opts.hls.addViewer(ROOM, id);
    w.context.clientManager.getSocketIdsByUserInRoom.mockImplementation((id: number) =>
      id === HOST_ID ? (opts.hostSockets ?? []) : (opts.ownSockets ?? []),
    );
  }
  if (opts.isEdge) {
    (w.context as { cascadeCoordinator: unknown }).cascadeCoordinator = {
      isEdgeRoom: () => true,
      handleCrossRegionJoin: async () => ({ isEdge: true }),
      fetchAndPipeExistingProducers: async () => [],
      fetchOriginParticipants: async () => [],
      fetchOriginRoomSnapshot: async () => null,
    };
  }
  if (opts.midJoin) {
    w.context.seatRepository.reclaimSeat.mockImplementation(async () => {
      opts.midJoin!();
      return { reclaimed: false };
    });
  }
  if (opts.priorRoomId) {
    w.context.clientManager.getClient.mockReturnValue({ roomId: opts.priorRoomId });
  }
  if (opts.redis) (w.context as { redis: unknown }).redis = opts.redis;
  if (opts.relay) (w.context as { cascadeRelay: unknown }).cascadeRelay = opts.relay;
  const socket = {
    id: "socket-self",
    data: { user: opts.joiner ?? user(VIEWER_ID) },
    join: vi.fn(),
  };
  const ack = await ackOf(socket, w.context);
  return { ack, socket, ...w };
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
      // The user's other sockets: one read, whatever the size of the Room.
      expect(context.userSocketRepository.getSocketIds).toHaveBeenCalledTimes(1);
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
      getProducer: vi.fn().mockReturnValue(undefined),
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
    expect(ack.quality).toEqual({
      hostLayers: null,
      ceilings: { wifi: "high", cellular: "low" },
    });
  });

  it("the ack carries the Host's layer count and the configured Auto ceilings", async () => {
    const { ack } = await join("livestream", 3);

    expect(ack.quality).toEqual({
      hostLayers: 2,
      ceilings: { wifi: "high", cellular: "low" },
    });
  });

  it.each<[string, LivestreamHostStatus]>([
    ["in the preview", { hostLive: false, hostAway: null }],
    ["live", { hostLive: true, hostAway: null }],
    ["away", { hostLive: true, hostAway: { since: 1_000, endsAt: 121_000 } }],
  ])("the ack tells a Host who is %s", async (_n, hostStatus) => {
    const { ack } = await join("livestream", 3, { hostStatus });

    expect(ack).toMatchObject(hostStatus);
  });

  it("ceilings follow the config, not a hard-coded default", async () => {
    const mutable = config as unknown as Record<string, string>;
    mutable.LIVESTREAM_QUALITY_CEILING_WIFI = "low";
    mutable.LIVESTREAM_QUALITY_CEILING_CELLULAR = "high";
    try {
      const { ack } = await join("livestream", 3);
      expect(ack.quality).toMatchObject({ ceilings: { wifi: "low", cellular: "high" } });
    } finally {
      mutable.LIVESTREAM_QUALITY_CEILING_WIFI = "high";
      mutable.LIVESTREAM_QUALITY_CEILING_CELLULAR = "low";
    }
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
    expect(ack).not.toHaveProperty("quality");
    expect(ack).not.toHaveProperty("livestream");
    expect(ack).not.toHaveProperty("hostLive");
    expect(ack).not.toHaveProperty("hostAway");
    expect(ack).not.toHaveProperty("playback");
  });
});

function entryEmits() {
  return emitToRoomMock.mock.calls.filter((c) => c[2] === "livestream:entry");
}

/** Lets the fire-and-forget entry path finish before asserting on it. */
async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

function fakeRedis(reply: () => Promise<unknown>) {
  return { eval: vi.fn(reply) };
}

const withEntry = (extra: Record<string, unknown> = {}) =>
  user(VIEWER_ID, { entry_animation_id: 11, slides_id: null, ...extra });

describe("room:join in a Livestream Room — livestream:entry", () => {
  beforeEach(() => {
    emitToRoomMock.mockClear();
    loggerMock.warn.mockClear();
  });

  it("a Viewer with an entry animation: one livestream:entry to the Room, on the same emit + relay path", async () => {
    const redis = fakeRedis(() => Promise.resolve(1));
    const relay = { hasRemotes: vi.fn().mockReturnValue(false) };
    const { ack, context } = await join("livestream", 10, {
      joiner: withEntry({ slides_id: 5 }),
      redis,
      relay,
    });
    await settle();

    expect(ack.success).toBe(true);
    expect(entryEmits()).toHaveLength(1);
    const [, roomId, , payload, cascadeRelay] = entryEmits()[0]!;
    expect(roomId).toBe(ROOM);
    expect(payload).toEqual({
      roomId: ROOM,
      userId: VIEWER_ID,
      name: `User ${VIEWER_ID}`,
      avatar: "a.jpg",
      entryAnimationId: 11,
      slidesId: 5,
    });
    expect(cascadeRelay).toBe(context.cascadeRelay);
    expect(roomUserJoinedEmits()).toHaveLength(0);
  });

  it("claims with the configured TTL and per-second cap, keyed by Room and user", async () => {
    const redis = fakeRedis(() => Promise.resolve(1));
    await join("livestream", 3, { joiner: withEntry(), redis });
    await settle();

    expect(redis.eval).toHaveBeenCalledTimes(1);
    const args = redis.eval.mock.calls[0] as unknown as unknown[];
    expect(args.slice(1)).toEqual([
      2,
      `room:${ROOM}:livestreamEntry:${VIEWER_ID}`,
      `room:${ROOM}:livestreamEntryRate`,
      "300",
      "1000",
      "2",
    ]);
  });

  it("a slide alone is enough; no avatar reads as null", async () => {
    const redis = fakeRedis(() => Promise.resolve(1));
    await join("livestream", 3, {
      joiner: user(VIEWER_ID, { slides_id: 9, avatar: "" }),
      redis,
    });
    await settle();

    expect(entryEmits()).toHaveLength(1);
    expect(entryEmits()[0]![3]).toMatchObject({
      avatar: null,
      entryAnimationId: null,
      slidesId: 9,
    });
  });

  it("no entry animation and no slide: no Redis call, no send", async () => {
    const redis = fakeRedis(() => Promise.resolve(1));
    await join("livestream", 3, { joiner: user(VIEWER_ID), redis });
    await settle();

    expect(redis.eval).not.toHaveBeenCalled();
    expect(entryEmits()).toHaveLength(0);
  });

  it("the Host joining their own Room: no Redis call, no send", async () => {
    const redis = fakeRedis(() => Promise.resolve(1));
    await join("livestream", 3, {
      joiner: user(HOST_ID, { entry_animation_id: 11 }),
      redis,
    });
    await settle();

    expect(redis.eval).not.toHaveBeenCalled();
    expect(entryEmits()).toHaveLength(0);
  });

  it("a second join by the same user inside the TTL (key already set): no send", async () => {
    const redis = fakeRedis(() => Promise.resolve(0));
    const { ack } = await join("livestream", 3, { joiner: withEntry(), redis });
    await settle();

    expect(ack.success).toBe(true);
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(entryEmits()).toHaveLength(0);
  });

  it("over the per-second cap: dropped, not queued — the path ends after one claim", async () => {
    const redis = fakeRedis(() => Promise.resolve(2));
    await join("livestream", 3, { joiner: withEntry(), redis });
    await settle();

    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(entryEmits()).toHaveLength(0);
  });

  it("a Redis error is logged; the join still succeeds and nothing is sent", async () => {
    const redis = fakeRedis(() => Promise.reject(new Error("redis down")));
    const { ack } = await join("livestream", 3, { joiner: withEntry(), redis });
    await settle();

    expect(ack.success).toBe(true);
    expect(entryEmits()).toHaveLength(0);
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.objectContaining({ roomId: ROOM, userId: VIEWER_ID }),
      expect.stringContaining("livestream:entry"),
    );
  });

  it("a Redis client that throws synchronously cannot fail the join", async () => {
    const redis = {
      eval: vi.fn(() => {
        throw new Error("not connected");
      }),
    };
    const { ack } = await join("livestream", 3, { joiner: withEntry(), redis });
    await settle();

    expect(ack.success).toBe(true);
    expect(entryEmits()).toHaveLength(0);
  });

  it("the join ack never waits on the entry path", async () => {
    const redis = fakeRedis(() => new Promise(() => {}));
    const { ack } = await join("livestream", 3, { joiner: withEntry(), redis });

    expect(ack.success).toBe(true);
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(entryEmits()).toHaveLength(0);
  });
});

describe("room:join in an Audio Room — no livestream:entry", () => {
  beforeEach(() => {
    emitToRoomMock.mockClear();
  });

  it("a joiner with an entry animation: room:userJoined as before, no livestream:entry, no Redis claim", async () => {
    const redis = fakeRedis(() => Promise.resolve(1));
    const { ack } = await join("audio", 3, { joiner: withEntry({ slides_id: 5 }), redis });
    await settle();

    expect(ack.success).toBe(true);
    expect(redis.eval).not.toHaveBeenCalled();
    expect(entryEmits()).toHaveLength(0);
    expect(roomUserJoinedEmits()).toHaveLength(1);
    const [, , , payload] = roomUserJoinedEmits()[0]!;
    expect(payload).toMatchObject({
      userId: VIEWER_ID,
      user: { id: VIEWER_ID, entry_animation_id: 11, slides_id: 5 },
    });
  });
});

describe("room:join in a private Livestream Room — the Viewer cap (3)", () => {
  const CAP = 3;
  /** The cap of Viewers plus the Host. */
  const FULL = CAP + 1;
  const stateOf = (isPrivate?: boolean) => ({
    id: ROOM,
    seatCount: 1,
    seatCountSource: "laravel",
    ...(isPrivate !== undefined && { isPrivate }),
  });

  beforeEach(() => {
    emitToRoomMock.mockClear();
    loggerMock.info.mockClear();
    vi.mocked(performRoomLeave).mockClear();
  });

  it.each([FULL, FULL + 50])("with %i sockets in: refused with room_full and the cap", async (size) => {
    const { ack, context, socket } = await join("livestream", size, { state: stateOf(true) });

    expect(ack).toEqual({ success: false, error: "room_full", cap: CAP });
    expect(socket.join).not.toHaveBeenCalled();
    expect(context.roomManager.state.adjustParticipantCount).not.toHaveBeenCalled();
    expect(context.userRoomRepository.setUserRoom).not.toHaveBeenCalled();
    expect(emitToRoomMock).not.toHaveBeenCalled();
    expect(loggerMock.info).toHaveBeenCalledWith(
      expect.objectContaining({ roomId: ROOM, userId: VIEWER_ID, cap: CAP }),
      expect.stringContaining("room:join rejected"),
    );
  });

  it("one place left: let in", async () => {
    const { ack, socket } = await join("livestream", FULL - 1, { state: stateOf(true) });

    expect(ack.success).toBe(true);
    expect(socket.join).toHaveBeenCalledWith(ROOM);
  });

  it("a stored participantCount that is too high refuses nobody", async () => {
    const { ack } = await join("livestream", 1, {
      state: { ...stateOf(true), participantCount: 500 },
    });

    expect(ack.success).toBe(true);
  });

  it("the Host always gets in", async () => {
    const { ack } = await join("livestream", FULL + 50, {
      state: stateOf(true),
      joiner: user(HOST_ID),
    });

    expect(ack.success).toBe(true);
  });

  it("a user who still has a socket in the Room gets in", async () => {
    const { ack } = await join("livestream", FULL + 50, {
      state: stateOf(true),
      ownSockets: ["old-socket"],
    });

    expect(ack.success).toBe(true);
  });

  it.each([
    ["a public Livestream Room", "livestream" as const, stateOf(false)],
    ["a Livestream Room with no stored fact", "livestream" as const, stateOf()],
    ["a Livestream Room with no state", "livestream" as const, undefined],
    ["a private Audio Room", "audio" as const, stateOf(true)],
    ["a private Room without a kind", undefined, stateOf(true)],
  ])("the private cap does not reach %s", async (_name, kind, state) => {
    const { ack } = await join(kind, FULL + 50, state ? { state } : {});

    expect(ack.success).toBe(true);
  });

  it("a refused user keeps the Room they are in", async () => {
    const { ack, context } = await join("livestream", FULL, {
      state: stateOf(true),
      priorRoomId: "old-room",
    });

    expect(ack.error).toBe("room_full");
    expect(performRoomLeave).not.toHaveBeenCalled();
    expect(context.clientManager.setClientRoom).not.toHaveBeenCalled();
  });

  it("a user who gets in leaves the Room they were in, as before", async () => {
    const { ack, context } = await join("livestream", FULL - 1, {
      state: stateOf(true),
      priorRoomId: "old-room",
    });

    expect(ack.success).toBe(true);
    expect(performRoomLeave).toHaveBeenCalledTimes(1);
    expect(context.clientManager.setClientRoom).toHaveBeenCalledWith("socket-self", ROOM);
  });

  it("reads the Room's state once per join", async () => {
    const { context } = await join("livestream", 1, { state: stateOf(true) });

    expect(context.roomManager.state.get).toHaveBeenCalledTimes(1);
  });
});

describe("room:join in a Livestream Room — the playback tier (limit 4)", () => {
  const WEBRTC = { tier: "webrtc", hlsUrl: null };
  const HLS = { tier: "hls", hlsUrl: null };
  const LIMIT = 4;
  const publicState = { id: ROOM, seatCount: 1, seatCountSource: "laravel", isPrivate: false };
  const open: LivestreamHlsController[] = [];
  const hls = () => {
    const controller = hlsController(true);
    open.push(controller);
    return controller;
  };

  const mutable = config as unknown as Record<string, number>;
  const original = mutable.LIVESTREAM_WEBRTC_VIEWER_LIMIT!;

  beforeEach(() => {
    mutable.LIVESTREAM_WEBRTC_VIEWER_LIMIT = LIMIT;
  });
  afterEach(() => {
    mutable.LIVESTREAM_WEBRTC_VIEWER_LIMIT = original;
    for (const controller of open.splice(0)) controller.stopAll();
  });

  // Flag off, the limit is a cap: the block below covers the refusal.
  it.each([0, LIMIT])("flag off, %i sockets in: WebRTC, and no HLS Viewer is kept", async (size) => {
    const { ack, context } = await join("livestream", size);

    expect(ack.playback).toEqual(WEBRTC);
    expect(context.livestreamHls.viewerCount(ROOM)).toBe(0);
  });

  it("the last place is WebRTC, the next Viewer is HLS; the Host takes no place", async () => {
    const last = await join("livestream", LIMIT, { hls: hls(), hostSockets: ["remote-0"] });
    expect(last.ack.playback).toEqual(WEBRTC);

    const next = await join("livestream", LIMIT + 1, { hls: hls(), hostSockets: ["remote-0"] });
    expect(next.ack.playback).toEqual(HLS);
    expect(next.context.livestreamHls.isHlsViewer(ROOM, "socket-self")).toBe(true);
    // The Host's producers are still told, as to everyone.
    expect(next.ack.host).toMatchObject({ videoProducerId: "host-video" });
  });

  it("HLS Viewers take no WebRTC place", async () => {
    const { ack } = await join("livestream", LIMIT + 5, {
      hls: hls(),
      hlsViewers: Array.from({ length: 6 }, (_, i) => `remote-${i}`),
    });

    expect(ack.playback).toEqual(WEBRTC);
  });

  it("two joins at once cannot both take the last place", async () => {
    const controller = hls();
    const w = world("livestream", LIMIT - 1);
    w.context.livestreamHls = controller;
    const sockets = w.context.io.sockets.adapter.rooms.get(ROOM)!;
    const acks = await Promise.all(
      [1, 2].map((n) => {
        const socket = {
          id: `new-${n}`,
          data: { user: user(5_000 + n) },
          join: vi.fn(() => sockets.add(`new-${n}`)),
        };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const handler = joinRoomHandler(socket as any, w.context as any);
        return new Promise<Record<string, unknown>>((resolve) => {
          void handler({ roomId: ROOM, seatCount: 1 }, (r) => resolve(r as Record<string, unknown>));
        });
      }),
    );

    expect(acks.map((a) => (a.playback as { tier: string }).tier).sort()).toEqual(["hls", "webrtc"]);
  });

  it("the Host is on WebRTC at any size", async () => {
    const { ack } = await join("livestream", 2000, { hls: hls(), joiner: user(HOST_ID) });

    expect(ack.playback).toEqual(WEBRTC);
  });

  it("a Viewer whose old WebRTC socket is still in reconnects on WebRTC; an old HLS one gives no place", async () => {
    const back = await join("livestream", 50, { hls: hls(), ownSockets: ["remote-9"] });
    expect(back.ack.playback).toEqual(WEBRTC);

    const hlsAgain = await join("livestream", 50, {
      hls: hls(),
      ownSockets: ["remote-9"],
      hlsViewers: ["remote-9"],
    });
    expect(hlsAgain.ack.playback).toEqual(HLS);
  });

  it("a private Room never enters the tier: a place under its cap is WebRTC, over it is refused", async () => {
    const mutable = config as unknown as Record<string, number>;
    mutable.LIVESTREAM_PRIVATE_VIEWER_CAP = LIMIT + 2;
    try {
      const state = { ...publicState, isPrivate: true };
      const inside = await join("livestream", LIMIT + 2, { hls: hls(), state });
      expect(inside.ack.playback).toEqual(WEBRTC);

      const over = await join("livestream", LIMIT + 3, { hls: hls(), state });
      expect(over.ack).toEqual({ success: false, error: "room_full", cap: LIMIT + 2 });
      expect(over.context.livestreamHls.viewerCount(ROOM)).toBe(0);
    } finally {
      mutable.LIVESTREAM_PRIVATE_VIEWER_CAP = 3;
    }
  });

  it("a Room locked while the join was running: WebRTC, whatever the stored flag said", async () => {
    const controller = hls();
    const { ack } = await join("livestream", 50, {
      hls: controller,
      state: publicState,
      midJoin: () => controller.onPrivateChanged(ROOM, true),
    });

    expect(ack.playback).toEqual(WEBRTC);
  });

  it("tier on, but this box is a cascade edge of the Room: no HLS here, so the limit is a cap", async () => {
    const inside = await join("livestream", LIMIT, { hls: hls(), state: publicState, isEdge: true });
    expect(inside.ack.playback).toEqual(WEBRTC);

    const over = await join("livestream", LIMIT + 1, { hls: hls(), state: publicState, isEdge: true });
    expect(over.ack).toEqual({ success: false, error: "room_full", cap: LIMIT });
  });

  it("the lock was heard but could not be stored: no HLS, and the private cap (3), not the limit", async () => {
    const controller = hls();
    controller.onPrivateChanged(ROOM, true);
    const inside = await join("livestream", 3, { hls: controller, state: publicState });
    expect(inside.ack.playback).toEqual(WEBRTC);

    const over = await join("livestream", 4, { hls: controller, state: publicState });
    expect(over.ack).toEqual({ success: false, error: "room_full", cap: 3 });
  });

  it("a full public Room refuses nobody", async () => {
    const { ack } = await join("livestream", 5_000, { hls: hls(), state: publicState });

    expect(ack).toMatchObject({ success: true, playback: HLS });
  });
});

/** One Room that keeps its sockets from join to join, as Socket.IO and the box do. */
function liveRoom() {
  const { context, cluster } = world("livestream", 0);
  const inRoom = context.io.sockets.adapter.rooms.get(ROOM)!;
  const userOf = new Map<string, number>();
  context.roomManager.getOrCreateRoom.mockImplementation(() => {
    context.roomManager.getRoom.mockReturnValue(cluster);
    return Promise.resolve(cluster);
  });
  context.clientManager.getSocketIdsByUserInRoom.mockImplementation((userId: number) =>
    [...inRoom].filter((id) => userOf.get(id) === userId),
  );
  const redis = fakeRedis(() => Promise.resolve(1));
  (context as { redis: unknown }).redis = redis;

  return {
    context,
    redis,
    async enter(userId: number, socketId = `socket-${userId}`) {
      const socket = {
        id: socketId,
        data: { user: user(userId, { entry_animation_id: 11 }) },
        join: vi.fn(() => {
          inRoom.add(socketId);
          userOf.set(socketId, userId);
        }),
      };
      const ack = await ackOf(socket, context);
      return { ack, socket };
    },
    leave: (userId: number) => inRoom.delete(`socket-${userId}`),
  };
}

describe("room:join in a public Livestream Room — the Viewer limit (2)", () => {
  const LIMIT = 2;
  const REFUSED = { success: false, error: "room_full", cap: LIMIT };
  const mutable = config as unknown as Record<string, number>;
  const original = mutable.LIVESTREAM_WEBRTC_VIEWER_LIMIT!;
  const [FIRST, SECOND, THIRD] = [101, 102, 103] as const;

  beforeEach(() => {
    mutable.LIVESTREAM_WEBRTC_VIEWER_LIMIT = LIMIT;
    emitToRoomMock.mockClear();
  });
  afterEach(() => {
    mutable.LIVESTREAM_WEBRTC_VIEWER_LIMIT = original;
  });

  async function fullRoom() {
    const room = liveRoom();
    for (const userId of [HOST_ID, FIRST, SECOND]) {
      expect((await room.enter(userId)).ack.success).toBe(true);
    }
    await settle();
    return room;
  }

  it("the third Viewer is refused, and nothing is written for that socket", async () => {
    const room = await fullRoom();
    vi.clearAllMocks();

    const { ack, socket } = await room.enter(THIRD);
    await settle();

    expect(ack).toEqual(REFUSED);
    expect(socket.join).not.toHaveBeenCalled();
    const { roomManager, clientManager, seatRepository, ...rest } = room.context;
    expect(roomManager.getOrCreateRoom).not.toHaveBeenCalled();
    expect(roomManager.state.save).not.toHaveBeenCalled();
    expect(roomManager.state.adjustParticipantCount).not.toHaveBeenCalled();
    expect(clientManager.setClientRoom).not.toHaveBeenCalled();
    expect(seatRepository.reclaimSeat).not.toHaveBeenCalled();
    expect(rest.autoCloseService.recordActivity).not.toHaveBeenCalled();
    expect(rest.userRoomRepository.setUserRoom).not.toHaveBeenCalled();
    expect(rest.statusCoalescer.submit).not.toHaveBeenCalled();
    expect(room.redis.eval).not.toHaveBeenCalled();
    expect(emitToRoomMock).not.toHaveBeenCalled();
  });

  it("the Host who comes last still gets in, and so does a Host who reloads", async () => {
    const room = liveRoom();
    for (const userId of [FIRST, SECOND, THIRD]) await room.enter(userId);

    expect((await room.enter(HOST_ID)).ack.success).toBe(true);
    room.leave(HOST_ID);
    expect((await room.enter(HOST_ID, "host-reloaded")).ack.success).toBe(true);
  });

  it("a second socket of a Viewer who is in the Room gets in", async () => {
    const room = await fullRoom();

    expect((await room.enter(FIRST, "second-tab")).ack.success).toBe(true);
    expect((await room.enter(THIRD)).ack).toEqual(REFUSED);
  });

  it("a place that frees goes to the next joiner, and only one", async () => {
    const room = await fullRoom();
    expect((await room.enter(THIRD)).ack).toEqual(REFUSED);

    room.leave(FIRST);

    expect((await room.enter(THIRD)).ack.success).toBe(true);
    expect((await room.enter(FIRST)).ack).toEqual(REFUSED);
  });

  it("a stored state that says public, or says nothing, gets this limit", async () => {
    const state = { id: ROOM, seatCount: 1, seatCountSource: "laravel" };

    for (const stored of [state, { ...state, isPrivate: false }]) {
      expect((await join("livestream", LIMIT + 1, { state: stored })).ack).toEqual(REFUSED);
      expect((await join("livestream", LIMIT, { state: stored })).ack.success).toBe(true);
    }
  });

  it("a private Room keeps its own cap (3)", async () => {
    const state = { id: ROOM, seatCount: 1, seatCountSource: "laravel", isPrivate: true };

    expect((await join("livestream", 3, { state })).ack.success).toBe(true);
    expect((await join("livestream", 4, { state })).ack).toEqual({ ...REFUSED, cap: 3 });
  });

  it.each(["audio" as const, undefined])("a Room of kind %s is never refused", async (kind) => {
    expect((await join(kind, 50)).ack.success).toBe(true);
  });
});
