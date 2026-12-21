import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as mediasoup from "mediasoup";
import type { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import { config } from "@src/config/index.js";
import { Errors } from "@src/shared/errors.js";
import { trackedConsumerCount } from "@src/domains/livestream-video/consumer-quality-state.js";
import { livestreamJoinView } from "@src/domains/livestream-video/livestream-join.js";
import {
  createWorld,
  opusRtpParameters,
  restoreLivestreamFlags,
  setLivestreamFlag,
  startWorkers,
  stopWorkers,
  vp8RtpParameters,
  vp8TwoLayerRtpParameters,
  type FakeSocket,
  type World,
} from "./harness.js";

const LIVE_ROOM = "1234567";
const AUDIO_ROOM = "7654321";
const HOST_ID = 42;
const VIEWER_ID = 77;

let world: World;

beforeAll(async () => {
  await startWorkers();
});

afterAll(() => {
  stopWorkers();
});

type Ceilings = { wifi: "high" | "low"; cellular: "high" | "low" };
type MutableCeilings = {
  LIVESTREAM_QUALITY_CEILING_WIFI: "high" | "low";
  LIVESTREAM_QUALITY_CEILING_CELLULAR: "high" | "low";
};
const originalCeilings = { ...(config as unknown as MutableCeilings) };
type MutableKeyframeDelay = { LIVESTREAM_KEYFRAME_REQUEST_DELAY_MS: number };
const originalKeyframeDelay = config.LIVESTREAM_KEYFRAME_REQUEST_DELAY_MS;

function setKeyframeDelay(ms: number): void {
  (config as unknown as MutableKeyframeDelay).LIVESTREAM_KEYFRAME_REQUEST_DELAY_MS = ms;
}

function setCeilings(c: Ceilings): void {
  const m = config as unknown as MutableCeilings;
  m.LIVESTREAM_QUALITY_CEILING_WIFI = c.wifi;
  m.LIVESTREAM_QUALITY_CEILING_CELLULAR = c.cellular;
}

afterEach(async () => {
  await world?.closeAll();
  restoreLivestreamFlags();
  setKeyframeDelay(originalKeyframeDelay);
  setCeilings({
    wifi: originalCeilings.LIVESTREAM_QUALITY_CEILING_WIFI,
    cellular: originalCeilings.LIVESTREAM_QUALITY_CEILING_CELLULAR,
  });
});

async function createTransport(
  s: FakeSocket,
  roomId: string,
  type: "producer" | "consumer",
): Promise<string> {
  const ack = await s.call("transport:create", { roomId, type });
  expect(ack.success).toBe(true);
  return ack.data.id as string;
}

type HostShape = "one-layer" | "two-layer";

function hostParams(shape: HostShape): mediasoup.types.RtpParameters {
  return shape === "two-layer" ? vp8TwoLayerRtpParameters() : vp8RtpParameters();
}

// The Host (Room owner on Seat 0) is live with a picture; one Viewer is in the Room.
async function liveRoom(shape: HostShape) {
  setLivestreamFlag(true);
  world = createWorld();
  const cluster = await world.buildCluster(LIVE_ROOM, "livestream");
  world.setHost(LIVE_ROOM, HOST_ID);
  const host = world.addSocket({
    userId: HOST_ID,
    rooms: [LIVE_ROOM],
    preseedProducers: true,
  });
  const viewer = world.addSocket({ userId: VIEWER_ID, rooms: [LIVE_ROOM] });
  const sendId = await createTransport(host, LIVE_ROOM, "producer");
  const produced = await host.call("video:produce", {
    roomId: LIVE_ROOM,
    transportId: sendId,
    kind: "video",
    rtpParameters: hostParams(shape),
  });
  expect(produced.success).toBe(true);
  return { cluster, host, viewer, producerId: produced.data.id as string };
}

async function consumeHost(
  s: FakeSocket,
  cluster: RoomMediaCluster,
  producerId: string,
): Promise<mediasoup.types.Consumer> {
  const recvId = await createTransport(s, LIVE_ROOM, "consumer");
  const ack = await s.call("video:consume", {
    roomId: LIVE_ROOM,
    transportId: recvId,
    producerId,
    rtpCapabilities: cluster.router!.rtpCapabilities,
  });
  expect(ack.success).toBe(true);
  return cluster.getConsumer(ack.data.id as string)!;
}

describe("video:newProducer tells Viewers how many layers the Host sends", () => {
  it.each([
    ["one-layer", 1],
    ["two-layer", 2],
  ] as const)("%s Host → layers %i, other fields unchanged", async (shape, layers) => {
    const { host, producerId } = await liveRoom(shape);

    const announced = host.events.filter((e) => e.event === "video:newProducer");
    expect(announced).toEqual([
      {
        event: "video:newProducer",
        via: "local.to",
        room: LIVE_ROOM,
        data: { producerId, userId: String(HOST_ID), layers },
      },
    ]);
  });
});

describe("room:join livestream view on a real cluster", () => {
  it.each([
    ["one-layer", 1],
    ["two-layer", 2],
  ] as const)("%s Host → hostLayers %i", async (shape, layers) => {
    const { cluster } = await liveRoom(shape);
    const view = livestreamJoinView(cluster, String(HOST_ID), [], 2);
    expect(view.quality.hostLayers).toBe(layers);
  });

  it("no picture yet → hostLayers null", async () => {
    setLivestreamFlag(true);
    world = createWorld();
    const cluster = await world.buildCluster(LIVE_ROOM, "livestream");
    const view = livestreamJoinView(cluster, String(HOST_ID), [], 1);
    expect(view.quality.hostLayers).toBeNull();
  });
});

describe("a new video consumer starts at the cellular ceiling (old frontend sends nothing)", () => {
  it.each([
    ["low", 0],
    ["high", 1],
  ] as const)("cellular ceiling %s → spatial layer %i", async (cellular, spatialLayer) => {
    setCeilings({ wifi: "high", cellular });
    const { cluster, viewer, producerId } = await liveRoom("two-layer");

    const consumer = await consumeHost(viewer, cluster, producerId);

    expect(consumer.type).toBe("simulcast");
    expect(consumer.preferredLayers?.spatialLayer).toBe(spatialLayer);
    // Created paused as before; the client's consumer:resume still starts it.
    expect(consumer.paused).toBe(true);
  });

  it("a one-layer Host still consumes as a plain stream", async () => {
    const { cluster, viewer, producerId } = await liveRoom("one-layer");

    const consumer = await consumeHost(viewer, cluster, producerId);

    expect(consumer.type).toBe("simple");
    expect(consumer.kind).toBe("video");
  });
});

type Choice = "auto" | "high" | "low" | "audio_only";
type Network = "wifi" | "cellular" | "unknown";

function setQuality(
  s: FakeSocket,
  consumerId: string,
  choice: Choice | string,
  network: Network | string,
  roomId = LIVE_ROOM,
) {
  return s.call("video:setQuality", { roomId, consumerId, choice, network });
}

describe("video:setQuality on a two-layer Host (default ceilings: Wi-Fi high, mobile low)", () => {
  // Expected values from the ticket's wire contract, not from the code.
  it.each([
    ["auto", "wifi", "high", 1],
    ["auto", "cellular", "low", 0],
    ["auto", "unknown", "low", 0],
    ["high", "wifi", "high", 1],
    ["high", "cellular", "high", 1],
    ["high", "unknown", "high", 1],
    ["low", "wifi", "low", 0],
    ["low", "cellular", "low", 0],
    ["low", "unknown", "low", 0],
  ] as const)("%s on %s → %s (spatial layer %i), picture running", async (choice, network, applied, layer) => {
    const { cluster, viewer, producerId } = await liveRoom("two-layer");
    const consumer = await consumeHost(viewer, cluster, producerId);
    await viewer.call("consumer:resume", { roomId: LIVE_ROOM, consumerId: consumer.id });

    const ack = await setQuality(viewer, consumer.id, choice, network);

    expect(ack).toEqual({ success: true, data: { applied } });
    expect(consumer.preferredLayers?.spatialLayer).toBe(layer);
    expect(consumer.paused).toBe(false);
  });

  it.each(["wifi", "cellular", "unknown"] as const)(
    "audio_only on %s pauses the picture and leaves the layer alone",
    async (network) => {
      const { cluster, viewer, producerId } = await liveRoom("two-layer");
      const consumer = await consumeHost(viewer, cluster, producerId);
      await viewer.call("consumer:resume", { roomId: LIVE_ROOM, consumerId: consumer.id });

      const ack = await setQuality(viewer, consumer.id, "audio_only", network);

      expect(ack).toEqual({ success: true, data: { applied: "audio_only" } });
      expect(consumer.paused).toBe(true);
      expect(consumer.preferredLayers?.spatialLayer).toBe(0);
    },
  );

  it("unknown follows the mobile-data ceiling, whatever it is set to", async () => {
    setCeilings({ wifi: "low", cellular: "high" });
    const { cluster, viewer, producerId } = await liveRoom("two-layer");
    const consumer = await consumeHost(viewer, cluster, producerId);

    expect(await setQuality(viewer, consumer.id, "auto", "unknown")).toEqual({
      success: true,
      data: { applied: "high" },
    });
    expect(await setQuality(viewer, consumer.id, "auto", "wifi")).toEqual({
      success: true,
      data: { applied: "low" },
    });
    expect(consumer.preferredLayers?.spatialLayer).toBe(0);
  });

  it("audio_only, then a picture choice, resumes at the chosen layer", async () => {
    const { cluster, viewer, producerId } = await liveRoom("two-layer");
    const consumer = await consumeHost(viewer, cluster, producerId);
    await viewer.call("consumer:resume", { roomId: LIVE_ROOM, consumerId: consumer.id });

    await setQuality(viewer, consumer.id, "audio_only", "wifi");
    expect(consumer.paused).toBe(true);

    const ack = await setQuality(viewer, consumer.id, "high", "cellular");
    expect(ack).toEqual({ success: true, data: { applied: "high" } });
    expect(consumer.paused).toBe(false);
    expect(consumer.preferredLayers?.spatialLayer).toBe(1);
  });

  it("leaves the Viewer's audio consumer untouched", async () => {
    const { cluster, host, viewer, producerId } = await liveRoom("two-layer");
    const sendId = [...host.client.transports.keys()][0]!;
    const mic = await host.call("audio:produce", {
      roomId: LIVE_ROOM,
      transportId: sendId,
      kind: "audio",
      rtpParameters: opusRtpParameters(),
    });
    expect(mic.success).toBe(true);
    const video = await consumeHost(viewer, cluster, producerId);
    const recvId = video.appData.transportId as string;
    const audioAck = await viewer.call("audio:consume", {
      roomId: LIVE_ROOM,
      transportId: recvId,
      producerId: mic.data.id,
      rtpCapabilities: cluster.router!.rtpCapabilities,
    });
    expect(audioAck.success).toBe(true);
    const audio = cluster.getConsumer(audioAck.data.id as string)!;
    await viewer.call("consumer:resume", { roomId: LIVE_ROOM, consumerId: audio.id });

    await setQuality(viewer, video.id, "audio_only", "cellular");
    expect(video.paused).toBe(true);
    expect(audio.paused).toBe(false);

    expect(await setQuality(viewer, audio.id, "audio_only", "cellular")).toEqual({
      success: false,
      error: Errors.CONSUMER_NOT_FOUND,
    });
    expect(audio.paused).toBe(false);
  });
});

describe("video:setQuality on a one-layer Host", () => {
  it.each([
    ["auto", "wifi"],
    ["auto", "cellular"],
    ["auto", "unknown"],
    ["high", "cellular"],
    ["low", "wifi"],
    ["low", "unknown"],
  ] as const)("%s on %s applies the one size as high", async (choice, network) => {
    const { cluster, viewer, producerId } = await liveRoom("one-layer");
    const consumer = await consumeHost(viewer, cluster, producerId);
    await viewer.call("consumer:resume", { roomId: LIVE_ROOM, consumerId: consumer.id });

    const ack = await setQuality(viewer, consumer.id, choice, network);

    expect(ack).toEqual({ success: true, data: { applied: "high" } });
    expect(consumer.paused).toBe(false);
  });

  it("audio_only pauses, then auto resumes", async () => {
    const { cluster, viewer, producerId } = await liveRoom("one-layer");
    const consumer = await consumeHost(viewer, cluster, producerId);
    await viewer.call("consumer:resume", { roomId: LIVE_ROOM, consumerId: consumer.id });

    expect(await setQuality(viewer, consumer.id, "audio_only", "wifi")).toEqual({
      success: true,
      data: { applied: "audio_only" },
    });
    expect(consumer.paused).toBe(true);

    expect(await setQuality(viewer, consumer.id, "auto", "wifi")).toEqual({
      success: true,
      data: { applied: "high" },
    });
    expect(consumer.paused).toBe(false);
  });
});

describe("video:setQuality GATE", () => {
  it("refuses another Viewer's consumer and leaves it untouched", async () => {
    const { cluster, viewer, producerId } = await liveRoom("two-layer");
    const other = world.addSocket({ userId: 88, rooms: [LIVE_ROOM] });
    const theirs = await consumeHost(other, cluster, producerId);
    await other.call("consumer:resume", { roomId: LIVE_ROOM, consumerId: theirs.id });

    const ack = await setQuality(viewer, theirs.id, "audio_only", "wifi");

    expect(ack).toEqual({ success: false, error: Errors.CONSUMER_NOT_FOUND });
    expect(theirs.paused).toBe(false);
    expect(theirs.preferredLayers?.spatialLayer).toBe(0);
  });

  it("refuses the same user's consumer on another socket", async () => {
    const { cluster, viewer, producerId } = await liveRoom("two-layer");
    const secondTab = world.addSocket({
      userId: VIEWER_ID,
      rooms: [LIVE_ROOM],
      socketId: "socket-77-b",
    });
    const theirs = await consumeHost(secondTab, cluster, producerId);

    expect(await setQuality(viewer, theirs.id, "high", "wifi")).toEqual({
      success: false,
      error: Errors.CONSUMER_NOT_FOUND,
    });
    expect(theirs.preferredLayers?.spatialLayer).toBe(0);
  });

  it("refuses an unknown consumer id", async () => {
    const { viewer } = await liveRoom("two-layer");
    expect(await setQuality(viewer, randomUUID(), "high", "wifi")).toEqual({
      success: false,
      error: Errors.CONSUMER_NOT_FOUND,
    });
  });

  it("refuses an Audio Room", async () => {
    setLivestreamFlag(true);
    world = createWorld();
    await world.buildCluster(AUDIO_ROOM, "audio");
    const viewer = world.addSocket({ userId: VIEWER_ID, rooms: [AUDIO_ROOM] });

    expect(await setQuality(viewer, randomUUID(), "high", "wifi", AUDIO_ROOM)).toEqual({
      success: false,
      error: Errors.NOT_LIVESTREAM_ROOM,
    });
  });

  it("refuses a socket that has not joined the Room", async () => {
    const { cluster, viewer, producerId } = await liveRoom("two-layer");
    const consumer = await consumeHost(viewer, cluster, producerId);
    viewer.socket.rooms.delete(LIVE_ROOM);

    expect(await setQuality(viewer, consumer.id, "audio_only", "wifi")).toEqual({
      success: false,
      error: Errors.NOT_IN_ROOM,
    });
    expect(consumer.paused).toBe(true);
    expect(consumer.preferredLayers?.spatialLayer).toBe(0);
  });

  it("refuses while the flag is off", async () => {
    const { cluster, viewer, producerId } = await liveRoom("two-layer");
    const consumer = await consumeHost(viewer, cluster, producerId);
    setLivestreamFlag(false);

    expect(await setQuality(viewer, consumer.id, "high", "wifi")).toEqual({
      success: false,
      error: Errors.LIVESTREAM_VIDEO_DISABLED,
    });
    expect(consumer.preferredLayers?.spatialLayer).toBe(0);
  });

  it.each([
    ["choice hd", { choice: "hd", network: "wifi" }],
    ["network 5g", { choice: "high", network: "5g" }],
    ["no network", { choice: "high" }],
    ["consumerId not a uuid", { choice: "high", network: "wifi", consumerId: "x" }],
  ])("refuses a bad payload (%s)", async (_n, patch) => {
    const { cluster, viewer, producerId } = await liveRoom("two-layer");
    const consumer = await consumeHost(viewer, cluster, producerId);

    const ack = await viewer.call("video:setQuality", {
      roomId: LIVE_ROOM,
      consumerId: consumer.id,
      ...patch,
    });

    expect(ack.success).toBe(false);
    expect(consumer.preferredLayers?.spatialLayer).toBe(0);
  });
});

describe("video:setQuality ordering: the last request sent is the final state", () => {
  async function resumedConsumer() {
    const { cluster, viewer, producerId } = await liveRoom("two-layer");
    const consumer = await consumeHost(viewer, cluster, producerId);
    await viewer.call("consumer:resume", { roomId: LIVE_ROOM, consumerId: consumer.id });
    return { viewer, consumer };
  }

  it("low then audio_only, fired without waiting → paused", async () => {
    const { viewer, consumer } = await resumedConsumer();

    const acks = await Promise.all([
      setQuality(viewer, consumer.id, "low", "wifi"),
      setQuality(viewer, consumer.id, "audio_only", "wifi"),
    ]);

    expect(acks.map((a) => a.data?.applied)).toEqual(["low", "audio_only"]);
    expect(consumer.paused).toBe(true);
  });

  it("audio_only, high, audio_only fired without waiting → paused", async () => {
    const { viewer, consumer } = await resumedConsumer();

    const acks = await Promise.all([
      setQuality(viewer, consumer.id, "audio_only", "wifi"),
      setQuality(viewer, consumer.id, "high", "wifi"),
      setQuality(viewer, consumer.id, "audio_only", "wifi"),
    ]);

    expect(acks.map((a) => a.data?.applied)).toEqual(["audio_only", "high", "audio_only"]);
    expect(consumer.paused).toBe(true);
  });

  it("audio_only then high, fired without waiting → running at the top layer", async () => {
    const { viewer, consumer } = await resumedConsumer();

    await Promise.all([
      setQuality(viewer, consumer.id, "audio_only", "wifi"),
      setQuality(viewer, consumer.id, "high", "wifi"),
    ]);

    expect(consumer.paused).toBe(false);
    expect(consumer.preferredLayers?.spatialLayer).toBe(1);
  });
});

describe("video:setQuality only resumes what it paused", () => {
  it("a picture choice before the client's consumer:resume sets the layer and leaves it paused", async () => {
    const { cluster, viewer, producerId } = await liveRoom("two-layer");
    const consumer = await consumeHost(viewer, cluster, producerId);

    const ack = await setQuality(viewer, consumer.id, "high", "wifi");

    expect(ack).toEqual({ success: true, data: { applied: "high" } });
    expect(consumer.preferredLayers?.spatialLayer).toBe(1);
    expect(consumer.paused).toBe(true);
  });

  it("audio_only on a never-resumed consumer, then a picture choice, resumes it", async () => {
    const { cluster, viewer, producerId } = await liveRoom("two-layer");
    const consumer = await consumeHost(viewer, cluster, producerId);

    await setQuality(viewer, consumer.id, "audio_only", "wifi");
    await setQuality(viewer, consumer.id, "low", "wifi");

    expect(consumer.paused).toBe(false);
  });

  it("a second picture choice after a resume does not resume again what the client paused", async () => {
    const { cluster, viewer, producerId } = await liveRoom("two-layer");
    const consumer = await consumeHost(viewer, cluster, producerId);
    await setQuality(viewer, consumer.id, "audio_only", "wifi");
    await setQuality(viewer, consumer.id, "high", "wifi");
    await consumer.pause();

    await setQuality(viewer, consumer.id, "low", "wifi");

    expect(consumer.paused).toBe(true);
    expect(consumer.preferredLayers?.spatialLayer).toBe(0);
  });
});

describe("video:setQuality keeps no state for closed consumers", () => {
  it("drops a consumer's entry when the Host's picture closes", async () => {
    const before = trackedConsumerCount();
    const { cluster, host, viewer, producerId } = await liveRoom("two-layer");
    const consumer = await consumeHost(viewer, cluster, producerId);
    await setQuality(viewer, consumer.id, "audio_only", "wifi");
    expect(trackedConsumerCount()).toBe(before + 1);

    const closed = await host.call("video:closeProducer", { roomId: LIVE_ROOM, producerId });
    expect(closed.success).toBe(true);

    await expect.poll(() => consumer.closed).toBe(true);
    expect(trackedConsumerCount()).toBe(before);
  });
});

describe("video:setQuality rate limit (each switch costs the Host a keyframe)", () => {
  it("limits per user and Room with the configured window", async () => {
    const { cluster, viewer, producerId } = await liveRoom("two-layer");
    const consumer = await consumeHost(viewer, cluster, producerId);

    await setQuality(viewer, consumer.id, "high", "wifi");

    expect(world.rateLimiter.isAllowed).toHaveBeenCalledWith(
      `video:setQuality:${VIEWER_ID}:${LIVE_ROOM}`,
      config.RATE_LIMIT_VIDEO_QUALITY_PER_WINDOW,
      config.RATE_LIMIT_VIDEO_QUALITY_WINDOW_SECONDS,
    );
  });

  it("refuses over the limit and leaves the consumer untouched", async () => {
    const { cluster, viewer, producerId } = await liveRoom("two-layer");
    const consumer = await consumeHost(viewer, cluster, producerId);
    await viewer.call("consumer:resume", { roomId: LIVE_ROOM, consumerId: consumer.id });
    world.rateLimiter.isAllowed.mockResolvedValueOnce(false);

    const ack = await setQuality(viewer, consumer.id, "audio_only", "wifi");

    expect(ack).toEqual({ success: false, error: Errors.RATE_LIMITED });
    expect(consumer.paused).toBe(false);
    expect(consumer.preferredLayers?.spatialLayer).toBe(0);
  });

  it("a request the GATE refuses costs no token", async () => {
    const { viewer } = await liveRoom("two-layer");

    await setQuality(viewer, randomUUID(), "high", "wifi");

    expect(world.rateLimiter.isAllowed).not.toHaveBeenCalled();
  });
});

describe("Host keyframe requests are spaced by the configured delay (video producer only)", () => {
  async function hostWithSendTransport() {
    setLivestreamFlag(true);
    world = createWorld();
    const cluster = await world.buildCluster(LIVE_ROOM, "livestream");
    world.setHost(LIVE_ROOM, HOST_ID);
    const host = world.addSocket({ userId: HOST_ID, rooms: [LIVE_ROOM], preseedProducers: true });
    const sendId = await createTransport(host, LIVE_ROOM, "producer");
    // mediasoup's dump does not report keyFrameRequestDelay, so read it off the produce call.
    const produceSpy = vi.spyOn(cluster.getTransport(sendId)!, "produce");
    return { cluster, host, sendId, produceSpy };
  }

  it("video:produce creates the Host's producer with the configured delay", async () => {
    setKeyframeDelay(750);
    const { cluster, host, sendId, produceSpy } = await hostWithSendTransport();

    const ack = await host.call("video:produce", {
      roomId: LIVE_ROOM,
      transportId: sendId,
      kind: "video",
      rtpParameters: vp8TwoLayerRtpParameters(),
    });

    expect(ack.success).toBe(true);
    expect(produceSpy).toHaveBeenCalledTimes(1);
    expect(produceSpy.mock.calls[0]![0]).toMatchObject({ kind: "video", keyFrameRequestDelay: 750 });
    expect(cluster.getProducer(ack.data.id as string)?.closed).toBe(false);
  });

  it("audio:produce in the same Room gets no delay", async () => {
    setKeyframeDelay(750);
    const { host, sendId, produceSpy } = await hostWithSendTransport();

    const ack = await host.call("audio:produce", {
      roomId: LIVE_ROOM,
      transportId: sendId,
      kind: "audio",
      rtpParameters: opusRtpParameters(),
    });

    expect(ack.success).toBe(true);
    expect(produceSpy).toHaveBeenCalledTimes(1);
    expect(produceSpy.mock.calls[0]![0]).not.toHaveProperty("keyFrameRequestDelay");
  });

  it("with the longest delay, a Viewer's layer switch requests are accepted and the consumer stays unpaused", async () => {
    setKeyframeDelay(2000);
    const { cluster, viewer, producerId } = await liveRoom("two-layer");
    const consumer = await consumeHost(viewer, cluster, producerId);
    await viewer.call("consumer:resume", { roomId: LIVE_ROOM, consumerId: consumer.id });

    expect(await setQuality(viewer, consumer.id, "high", "wifi")).toEqual({
      success: true,
      data: { applied: "high" },
    });
    expect(consumer.preferredLayers?.spatialLayer).toBe(1);
    expect(consumer.paused).toBe(false);

    expect(await setQuality(viewer, consumer.id, "low", "wifi")).toEqual({
      success: true,
      data: { applied: "low" },
    });
    expect(consumer.preferredLayers?.spatialLayer).toBe(0);
    expect(consumer.paused).toBe(false);
  });
});
