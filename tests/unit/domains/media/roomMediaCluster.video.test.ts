import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("mediasoup", () => ({}));
vi.mock("@src/config/index.js", () => ({
  config: {
    LOG_LEVEL: "silent",
    MAX_LISTENERS_PER_DISTRIBUTION_ROUTER: 500,
    MAX_ROOMS_PER_WORKER: 100,
  },
}));
vi.mock("@src/domains/media/routerManager.js", () => ({
  RouterManager: vi.fn(),
}));

import { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import { RouterManager } from "@src/domains/media/routerManager.js";
import { AUDIO_ROOM_MEDIA_PROFILE } from "@src/domains/media/room-media-profile.js";

const spikeProfile = {
  kind: "livestream" as const,
  mediaCodecs: [],
  maxIncomingBitrate: 3_000_000,
  supportsVideo: true,
};

function mockRouterManager(pid: number) {
  const transports = new Map<string, unknown>();
  let piped = 0;
  return {
    router: {
      pipeToRouter: vi.fn(async () => ({
        pipeProducer: { id: `piped-${pid}-${piped++}`, on: vi.fn() },
      })),
    },
    audioObserver: null,
    worker: { pid },
    initialize: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    createWebRtcTransport: vi.fn(async () => {
      const t = { id: `t-${pid}-${transports.size}`, observer: { on: vi.fn() } };
      transports.set(t.id, t);
      return t;
    }),
    getTransport: vi.fn((id: string) => transports.get(id)),
    registerProducer: vi.fn(),
    getProducer: vi.fn(),
  };
}

function mockVideoProducer(id: string) {
  const closeHandlers: (() => void)[] = [];
  return {
    id,
    kind: "video",
    closed: false,
    on: vi.fn(),
    observer: {
      on: vi.fn((event: string, h: () => void) => {
        if (event === "close") closeHandlers.push(h);
      }),
    },
    fireClose() {
      this.closed = true;
      closeHandlers.forEach((h) => h());
    },
    close: vi.fn(function (this: { fireClose(): void }) {
      this.fireClose();
    }),
  };
}

const workerManager = {
  getLeastLoadedWorker: vi.fn().mockReturnValue({ pid: 2000 }),
  getWebRtcServer: vi.fn().mockReturnValue(null),
  incrementRouterCount: vi.fn(),
  decrementRouterCount: vi.fn(),
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyMock = any;

function setup(profile?: typeof spikeProfile) {
  const managers = [mockRouterManager(1), mockRouterManager(2), mockRouterManager(3)];
  let i = 0;
  (RouterManager as AnyMock).mockImplementation(() => managers[i++]);
  const cluster = profile
    ? new RoomMediaCluster(workerManager as AnyMock, logger, profile as AnyMock)
    : new RoomMediaCluster(workerManager as AnyMock, logger);
  const [source, dist] = managers as [AnyMock, AnyMock, AnyMock];
  return { cluster, source, dist };
}

describe("RoomMediaCluster — room media profile", () => {
  beforeEach(() => vi.clearAllMocks());

  it("builds source and distribution routers from the same profile", async () => {
    const { cluster } = setup(spikeProfile);
    await cluster.initialize();
    await cluster.createWebRtcTransport(false);

    const calls = (RouterManager as AnyMock).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][3]).toBe(spikeProfile);
    expect(calls[1][3]).toBe(spikeProfile);
    expect(cluster.supportsVideo).toBe(true);
    expect(cluster.kind).toBe("livestream");
  });

  it("defaults to the Audio Room profile", async () => {
    const { cluster } = setup();
    await cluster.initialize();
    await cluster.createWebRtcTransport(false);

    const calls = (RouterManager as AnyMock).mock.calls;
    expect(calls[0][3]).toBe(AUDIO_ROOM_MEDIA_PROFILE);
    expect(calls[1][3]).toBe(AUDIO_ROOM_MEDIA_PROFILE);
    expect(cluster.supportsVideo).toBe(false);
    expect(cluster.kind).toBe("audio");
  });
});

describe("RoomMediaCluster.registerVideoProducer", () => {
  beforeEach(() => vi.clearAllMocks());

  it("registers on the source router with no client leg and pipes to every distribution router", async () => {
    const { cluster, source } = setup(spikeProfile);
    await cluster.initialize();
    const listenerTransport = await cluster.createWebRtcTransport(false);
    const producer = mockVideoProducer("v-1");

    await cluster.registerVideoProducer(producer as AnyMock, 1);

    expect(source.registerProducer).toHaveBeenCalledWith(producer);
    expect(source.router.pipeToRouter).toHaveBeenCalledWith(
      expect.objectContaining({ producerId: "v-1" }),
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const piped = (cluster as any).distributionRouters[0];
    expect(piped.pipedProducerMap.has("v-1")).toBe(true);
    expect(listenerTransport).toBeDefined();
  });

  it("stays out of the audio producer list that cascade edges and the mode gate read", async () => {
    const { cluster, source } = setup(spikeProfile);
    await cluster.initialize();
    source.getProducer.mockReturnValue({
      id: "v-1",
      kind: "video",
      closed: false,
      paused: false,
      appData: { userId: 1 },
    });

    await cluster.registerVideoProducer(mockVideoProducer("v-1") as AnyMock, 1);

    expect(cluster.getSourceProducers()).toEqual([]);
    expect(cluster.getResumedAudioProducerCount()).toBe(0);
  });

  it("pipes a live video producer to a distribution router created later", async () => {
    const { cluster, source, dist } = setup(spikeProfile);
    await cluster.initialize();
    await cluster.registerVideoProducer(mockVideoProducer("v-1") as AnyMock, 1);

    await cluster.createWebRtcTransport(false);

    expect(source.router.pipeToRouter).toHaveBeenCalledWith(
      expect.objectContaining({ producerId: "v-1", router: dist.router }),
    );
  });

  it("counts audio and video producers in the new distribution router's log line", async () => {
    const { cluster } = setup(spikeProfile);
    await cluster.initialize();
    await cluster.registerProducer(mockVideoProducer("a-1") as AnyMock);
    await cluster.registerVideoProducer(mockVideoProducer("v-1") as AnyMock, 1);

    await cluster.createWebRtcTransport(false);

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ pipedProducers: 2 }),
      "RoomMediaCluster: distribution router created",
    );
  });

  it("knows a registered video producer as video, and nothing else", async () => {
    const { cluster } = setup(spikeProfile);
    await cluster.initialize();
    const video = mockVideoProducer("v-1");
    await cluster.registerProducer(mockVideoProducer("a-1") as AnyMock);
    await cluster.registerVideoProducer(video as AnyMock, 1);

    expect(cluster.isVideoProducer("v-1")).toBe(true);
    expect(cluster.isVideoProducer("a-1")).toBe(false);
    expect(cluster.isVideoProducer("unknown")).toBe(false);
    video.fireClose();
    expect(cluster.isVideoProducer("v-1")).toBe(false);
  });

  it("forgets a closed video producer, so a later distribution router does not try to pipe it", async () => {
    const { cluster, source } = setup(spikeProfile);
    await cluster.initialize();
    const producer = mockVideoProducer("v-1");
    await cluster.registerVideoProducer(producer as AnyMock, 1);

    producer.fireClose();
    await cluster.createWebRtcTransport(false);

    expect(source.router.pipeToRouter).not.toHaveBeenCalled();
  });
});

describe("RoomMediaCluster — audio source producers", () => {
  beforeEach(() => vi.clearAllMocks());

  // As in mediasoup: a dead transport fires `transportclose` and then the
  // observer's `close`; a bare close() fires only the observer's.
  function audioProducer(id: string, appData: object = {}) {
    const producer = { ...mockVideoProducer(id), kind: "audio", appData };
    const dieWithTransport = () => {
      producer.closed = true;
      for (const [event, handler] of producer.on.mock.calls) {
        if (event === "transportclose") handler();
      }
      producer.fireClose();
    };
    return Object.assign(producer, { dieWithTransport });
  }

  async function clusterWith(producers: ReturnType<typeof audioProducer>[]) {
    const { cluster, source } = setup();
    await cluster.initialize();
    source.getProducer.mockImplementation((id: string) => producers.find((p) => p.id === id));
    for (const p of producers) await cluster.registerProducer(p as AnyMock);
    return { cluster, source };
  }

  const pipedIds = (source: AnyMock) =>
    source.router.pipeToRouter.mock.calls.map(([arg]: [{ producerId: string }]) => arg.producerId);

  it.each([
    ["producer.close()", (p: ReturnType<typeof audioProducer>) => p.close()],
    ["its transport closing", (p: ReturnType<typeof audioProducer>) => p.dieWithTransport()],
  ])("forgets a producer ended by %s, so a later distribution router pipes only live ones", async (_name, end) => {
    const [dead, live] = [audioProducer("a-dead"), audioProducer("a-live")];
    const { cluster, source } = await clusterWith([dead, live]);

    end(dead);
    await cluster.createWebRtcTransport(false);

    expect(pipedIds(source)).toEqual(["a-live"]);
  });

  it("never tracks a producer that was closed before it was registered", async () => {
    const dead = audioProducer("a-dead");
    dead.close();
    const { cluster, source } = await clusterWith([dead]);

    await cluster.createWebRtcTransport(false);

    expect(pipedIds(source)).toEqual([]);
  });

  it("lists a user's own open mics: no music, no other user, nothing piped in", async () => {
    const mine = audioProducer("mine", { userId: 7, source: "mic" });
    const closed = audioProducer("closed", { userId: 7, source: "mic" });
    const { cluster } = await clusterWith([
      mine,
      closed,
      audioProducer("music", { userId: 7, source: "music" }),
      audioProducer("other", { userId: 8, source: "mic" }),
      audioProducer("reverse-piped", { userId: 7, source: "mic", viaReversePipe: true }),
      audioProducer("forward-piped"),
    ]);
    closed.close();

    expect(cluster.openMicsOf(7)).toEqual([mine]);
    expect(cluster.openMicsOf(9)).toEqual([]);
  });
});

describe("RoomMediaCluster — one tracked video producer per user", () => {
  beforeEach(() => vi.clearAllMocks());

  async function ready() {
    const h = setup(spikeProfile);
    await h.cluster.initialize();
    return h;
  }

  it("returns nothing on a user's first register", async () => {
    const { cluster } = await ready();

    const displaced = await cluster.registerVideoProducer(
      mockVideoProducer("v-1") as AnyMock,
      7,
    );

    expect(displaced).toBeUndefined();
    expect(cluster.getVideoProducerIdOf(7)).toBe("v-1");
  });

  it("hands back the user's previous producer, still open, and tracks the new one", async () => {
    const { cluster } = await ready();
    const first = mockVideoProducer("v-1");
    await cluster.registerVideoProducer(first as AnyMock, 7);

    const displaced = await cluster.registerVideoProducer(
      mockVideoProducer("v-2") as AnyMock,
      7,
    );

    expect(displaced).toBe(first);
    expect(first.close).not.toHaveBeenCalled();
    expect(first.closed).toBe(false);
    expect(cluster.getVideoProducerIdOf(7)).toBe("v-2");
  });

  it("does not displace another user's producer", async () => {
    const { cluster } = await ready();
    await cluster.registerVideoProducer(mockVideoProducer("v-1") as AnyMock, 7);

    const displaced = await cluster.registerVideoProducer(
      mockVideoProducer("v-2") as AnyMock,
      8,
    );

    expect(displaced).toBeUndefined();
    expect(cluster.getVideoProducerIdOf(7)).toBe("v-1");
    expect(cluster.getVideoProducerIdOf(8)).toBe("v-2");
  });

  it("returns nothing for a producer closed while piping and keeps the previous entry", async () => {
    const { cluster, source } = await ready();
    await cluster.createWebRtcTransport(false);
    await cluster.registerVideoProducer(mockVideoProducer("v-1") as AnyMock, 7);
    const late = mockVideoProducer("v-2");
    source.router.pipeToRouter.mockImplementationOnce(async () => {
      late.fireClose();
      return { pipeProducer: { id: "piped-late", on: vi.fn() } };
    });

    const displaced = await cluster.registerVideoProducer(late as AnyMock, 7);

    expect(displaced).toBeUndefined();
    expect(cluster.getVideoProducerIdOf(7)).toBe("v-1");
  });

  it("leaves the per-user entry alone when piping throws", async () => {
    const { cluster, source } = await ready();
    await cluster.createWebRtcTransport(false);
    await cluster.registerVideoProducer(mockVideoProducer("v-1") as AnyMock, 7);
    source.router.pipeToRouter.mockRejectedValue(
      new Error("handler already exists"),
    );

    await expect(
      cluster.registerVideoProducer(mockVideoProducer("v-2") as AnyMock, 7),
    ).rejects.toThrow("already exists");

    expect(cluster.getVideoProducerIdOf(7)).toBe("v-1");
  });

  it("forgets a tracked producer once it closes", async () => {
    const { cluster } = await ready();
    const producer = mockVideoProducer("v-1");
    await cluster.registerVideoProducer(producer as AnyMock, 7);

    producer.fireClose();

    expect(cluster.getVideoProducerIdOf(7)).toBeNull();
  });

  it("closing a displaced producer does not clear the newer entry", async () => {
    const { cluster } = await ready();
    await cluster.registerVideoProducer(mockVideoProducer("v-1") as AnyMock, 7);
    const displaced = await cluster.registerVideoProducer(
      mockVideoProducer("v-2") as AnyMock,
      7,
    );

    (displaced as AnyMock).fireClose();

    expect(cluster.getVideoProducerIdOf(7)).toBe("v-2");
  });

  it("closeVideoProducerOf closes the user's producer and reports it", async () => {
    const { cluster } = await ready();
    const producer = mockVideoProducer("v-1");
    await cluster.registerVideoProducer(producer as AnyMock, 7);

    expect(cluster.closeVideoProducerOf(7)).toBe(true);
    expect(producer.close).toHaveBeenCalledOnce();
    expect(cluster.getVideoProducerIdOf(7)).toBeNull();
    expect(cluster.closeVideoProducerOf(7)).toBe(false);
  });

  it("closeVideoProducerOf is false for a user with no video producer", async () => {
    const { cluster } = await ready();

    expect(cluster.closeVideoProducerOf(7)).toBe(false);
  });

  it("close() forgets every user's video producer", async () => {
    const { cluster } = await ready();
    await cluster.registerVideoProducer(mockVideoProducer("v-1") as AnyMock, 7);

    await cluster.close();

    expect(cluster.getVideoProducerIdOf(7)).toBeNull();
  });
});
