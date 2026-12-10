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
  });

  it("defaults to the Audio Room profile", async () => {
    const { cluster } = setup();
    await cluster.initialize();
    await cluster.createWebRtcTransport(false);

    const calls = (RouterManager as AnyMock).mock.calls;
    expect(calls[0][3]).toBe(AUDIO_ROOM_MEDIA_PROFILE);
    expect(calls[1][3]).toBe(AUDIO_ROOM_MEDIA_PROFILE);
    expect(cluster.supportsVideo).toBe(false);
  });
});

describe("RoomMediaCluster.registerVideoProducer", () => {
  beforeEach(() => vi.clearAllMocks());

  it("registers on the source router with no client leg and pipes to every distribution router", async () => {
    const { cluster, source } = setup(spikeProfile);
    await cluster.initialize();
    const listenerTransport = await cluster.createWebRtcTransport(false);
    const producer = mockVideoProducer("v-1");

    await cluster.registerVideoProducer(producer as AnyMock);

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

    await cluster.registerVideoProducer(mockVideoProducer("v-1") as AnyMock);

    expect(cluster.getSourceProducers()).toEqual([]);
    expect(cluster.getResumedAudioProducerCount()).toBe(0);
  });

  it("pipes a live video producer to a distribution router created later", async () => {
    const { cluster, source, dist } = setup(spikeProfile);
    await cluster.initialize();
    await cluster.registerVideoProducer(mockVideoProducer("v-1") as AnyMock);

    await cluster.createWebRtcTransport(false);

    expect(source.router.pipeToRouter).toHaveBeenCalledWith(
      expect.objectContaining({ producerId: "v-1", router: dist.router }),
    );
  });

  it("counts audio and video producers in the new distribution router's log line", async () => {
    const { cluster } = setup(spikeProfile);
    await cluster.initialize();
    await cluster.registerProducer(mockVideoProducer("a-1") as AnyMock);
    await cluster.registerVideoProducer(mockVideoProducer("v-1") as AnyMock);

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
    await cluster.registerVideoProducer(video as AnyMock);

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
    await cluster.registerVideoProducer(producer as AnyMock);

    producer.fireClose();
    await cluster.createWebRtcTransport(false);

    expect(source.router.pipeToRouter).not.toHaveBeenCalled();
  });
});
