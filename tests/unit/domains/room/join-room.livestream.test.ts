import { beforeEach, describe, expect, it, vi } from "vitest";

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
import { config } from "@src/config/index.js";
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
      sockets: { sockets: new Map() },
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
  };
  return { context, fetchSockets };
}

async function join(
  kind: "audio" | "livestream" | undefined,
  size: number,
  opts: {
    joiner?: ReturnType<typeof user>;
    redis?: unknown;
    relay?: unknown;
    hostStatus?: LivestreamHostStatus;
  } = {},
) {
  const w = world(kind, size, opts.hostStatus);
  if (opts.redis) (w.context as { redis: unknown }).redis = opts.redis;
  if (opts.relay) (w.context as { cascadeRelay: unknown }).cascadeRelay = opts.relay;
  const socket = {
    id: "socket-self",
    data: { user: opts.joiner ?? user(VIEWER_ID) },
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
