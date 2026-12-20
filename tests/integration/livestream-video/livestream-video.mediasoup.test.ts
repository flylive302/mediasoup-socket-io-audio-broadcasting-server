import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as mediasoup from "mediasoup";
import type { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import type { RoomKind } from "@src/integrations/laravelClient.js";
import { Errors } from "@src/shared/errors.js";
import {
  codecMimeTypes,
  createWorld,
  distributionRouterCaps,
  getWorkers,
  opusRtpParameters,
  restoreLivestreamFlags,
  setLivestreamFlag,
  startWorkers,
  stopWorkers,
  vp8RtpParameters,
  vp8SimulcastRtpParameters,
  type FakeSocket,
  type World,
} from "./harness.js";

const LIVE_ROOM = "1234567";
const AUDIO_ROOM = "7654321";
const SENDER_ID = 42;
const WATCHER_ID = 77;

// Hand-copied from `git show HEAD:src/config/mediasoup.ts` — never import the live
// config here, or this baseline would drift with the change under test.
const TODAYS_AUDIO_CODECS = [
  {
    kind: "audio",
    mimeType: "audio/opus",
    clockRate: 48000,
    channels: 2,
    parameters: {
      useinbandfec: 1,
      usedtx: 1,
      minptime: 10,
      "sprop-stereo": 1,
    },
  },
] as unknown as mediasoup.types.RtpCodecCapability[];

let world: World;

beforeAll(async () => {
  await startWorkers();
});

afterAll(() => {
  stopWorkers();
});

afterEach(async () => {
  await world?.closeAll();
  restoreLivestreamFlags();
});

function newWorld(enabled: boolean): World {
  setLivestreamFlag(enabled);
  world = createWorld();
  return world;
}

async function createTransport(
  s: FakeSocket,
  roomId: string,
  type: "producer" | "consumer",
): Promise<string> {
  const ack = await s.call("transport:create", { roomId, type });
  expect(ack.success).toBe(true);
  return ack.data.id as string;
}

function produceVideo(
  s: FakeSocket,
  roomId: string,
  transportId: string,
  rtpParameters = vp8RtpParameters(),
) {
  return s.call("video:produce", {
    roomId,
    transportId,
    kind: "video",
    rtpParameters,
  });
}

function consumeVideo(
  s: FakeSocket,
  cluster: RoomMediaCluster,
  roomId: string,
  transportId: string,
  producerId: string,
) {
  return s.call("video:consume", {
    roomId,
    transportId,
    producerId,
    rtpCapabilities: cluster.router!.rtpCapabilities,
  });
}

async function baselineAudioCaps(): Promise<string> {
  const router = await getWorkers()[0]!.createRouter({
    mediaCodecs: TODAYS_AUDIO_CODECS,
  });
  const caps = JSON.stringify(router.rtpCapabilities);
  router.close();
  return caps;
}

// The sender is the Host: Room owner on Seat 0, Go Live verdict allowed (harness default).
async function livestreamSetup() {
  const w = newWorld(true);
  const cluster = await w.buildCluster(LIVE_ROOM, "livestream");
  w.setHost(LIVE_ROOM, SENDER_ID);
  const sender = w.addSocket({
    userId: SENDER_ID,
    rooms: [LIVE_ROOM],
    preseedProducers: true,
  });
  const watcher = w.addSocket({ userId: WATCHER_ID, rooms: [LIVE_ROOM] });
  return { w, cluster, sender, watcher };
}

describe("LIVESTREAM_VIDEO_ENABLED unset", () => {
  it("gives a Livestream Room no video codec on source or distribution routers", async () => {
    const w = newWorld(false);
    const cluster = await w.buildCluster(LIVE_ROOM, "livestream");
    const watcher = w.addSocket({ userId: WATCHER_ID, rooms: [LIVE_ROOM] });
    await createTransport(watcher, LIVE_ROOM, "consumer");

    const source = cluster.router!.rtpCapabilities;
    const dist = distributionRouterCaps(cluster);
    for (const caps of [source, dist]) {
      expect((caps.codecs ?? []).some((c) => c.kind === "video")).toBe(false);
    }
  });

  it("refuses video:produce and video:consume with valid payloads", async () => {
    const w = newWorld(false);
    const cluster = await w.buildCluster(LIVE_ROOM, "livestream");
    w.setHost(LIVE_ROOM, SENDER_ID);
    const sender = w.addSocket({ userId: SENDER_ID, rooms: [LIVE_ROOM] });
    const transportId = await createTransport(sender, LIVE_ROOM, "producer");

    const produce = await produceVideo(sender, LIVE_ROOM, transportId);
    const consume = await consumeVideo(
      sender,
      cluster,
      LIVE_ROOM,
      randomUUID(),
      randomUUID(),
    );

    expect(produce).toEqual({
      success: false,
      error: Errors.LIVESTREAM_VIDEO_DISABLED,
    });
    expect(consume).toEqual({
      success: false,
      error: Errors.LIVESTREAM_VIDEO_DISABLED,
    });
    expect(cluster.getSourceProducers()).toEqual([]);
    expect(sender.events.some((e) => e.event === "video:newProducer")).toBe(
      false,
    );
  });
});

describe("Audio Rooms stay byte-identical to today", () => {
  it.each([
    ["flag off, kind audio", false, "audio"],
    ["flag off, kind livestream", false, "livestream"],
    ["flag on, kind audio", true, "audio"],
  ] as const)("source and distribution caps match today's list (%s)", async (_n, enabled, kind) => {
    const baseline = await baselineAudioCaps();
    const w = newWorld(enabled);
    const cluster = await w.buildCluster(AUDIO_ROOM, kind);
    const watcher = w.addSocket({ userId: WATCHER_ID, rooms: [AUDIO_ROOM] });
    await createTransport(watcher, AUDIO_ROOM, "consumer");

    expect(JSON.stringify(cluster.router!.rtpCapabilities)).toBe(baseline);
    expect(JSON.stringify(distributionRouterCaps(cluster))).toBe(baseline);
  });
});

describe("Livestream Room media profile", () => {
  it("offers exactly opus, VP8 and rtx on source and distribution routers", async () => {
    const w = newWorld(true);
    const live = await w.buildCluster(LIVE_ROOM, "livestream");
    const audio = await w.buildCluster(AUDIO_ROOM, "audio");
    const watcher = w.addSocket({
      userId: WATCHER_ID,
      rooms: [LIVE_ROOM, AUDIO_ROOM],
    });
    await createTransport(watcher, LIVE_ROOM, "consumer");
    await createTransport(watcher, AUDIO_ROOM, "consumer");

    const expected = ["audio/opus", "video/VP8", "video/rtx"].sort();
    const liveCaps = [
      live.router!.rtpCapabilities,
      distributionRouterCaps(live),
    ];
    const audioCaps = [
      audio.router!.rtpCapabilities,
      distributionRouterCaps(audio),
    ];
    for (const [i, caps] of liveCaps.entries()) {
      expect(codecMimeTypes(caps).sort()).toEqual(expected);
      const liveOpus = caps.codecs!.find((c) => c.mimeType === "audio/opus");
      const audioOpus = audioCaps[i]!.codecs!.find(
        (c) => c.mimeType === "audio/opus",
      );
      expect(liveOpus).toEqual(audioOpus);
    }
  });
});

describe("transport ingress cap per Room", () => {
  async function ingressCap(
    roomId: string,
    kind: RoomKind,
    type: "producer" | "consumer",
  ) {
    const w = newWorld(true);
    const cluster = await w.buildCluster(roomId, kind);
    const s = w.addSocket({ userId: SENDER_ID, rooms: [roomId] });
    const transportId = await createTransport(s, roomId, type);
    const [stats] = await cluster.getTransport(transportId)!.getStats();
    return stats!.maxIncomingBitrate;
  }

  it.each(["producer", "consumer"] as const)(
    "an Audio Room %s transport keeps the 256 kbps cap",
    async (type) => {
      expect(await ingressCap(AUDIO_ROOM, "audio", type)).toBe(256_000);
    },
  );

  it.each(["producer", "consumer"] as const)(
    "a Livestream Room %s transport gets 3 Mbps",
    async (type) => {
      expect(await ingressCap(LIVE_ROOM, "livestream", type)).toBe(3_000_000);
    },
  );
});

describe("video events refuse outside Livestream Rooms", () => {
  it("refuses both events when the flag is on but the Room is kind audio", async () => {
    const w = newWorld(true);
    const cluster = await w.buildCluster(AUDIO_ROOM, "audio");
    w.setHost(AUDIO_ROOM, SENDER_ID);
    const sender = w.addSocket({ userId: SENDER_ID, rooms: [AUDIO_ROOM] });
    const transportId = await createTransport(sender, AUDIO_ROOM, "producer");

    const produce = await produceVideo(sender, AUDIO_ROOM, transportId);
    const consume = await consumeVideo(
      sender,
      cluster,
      AUDIO_ROOM,
      randomUUID(),
      randomUUID(),
    );

    expect(produce.error).toBe(Errors.NOT_LIVESTREAM_ROOM);
    expect(consume.error).toBe(Errors.NOT_LIVESTREAM_ROOM);
  });

  it("refuses both events on an edge Room", async () => {
    const { w, cluster, sender } = await livestreamSetup();
    const transportId = await createTransport(sender, LIVE_ROOM, "producer");
    w.setCascadeCoordinator({ isEdgeRoom: () => true });

    const produce = await produceVideo(sender, LIVE_ROOM, transportId);
    const consume = await consumeVideo(
      sender,
      cluster,
      LIVE_ROOM,
      randomUUID(),
      randomUUID(),
    );

    expect(produce.error).toBe(Errors.LIVESTREAM_VIDEO_DISABLED);
    expect(consume.error).toBe(Errors.LIVESTREAM_VIDEO_DISABLED);
  });

  it("refuses video:produce from a socket that has not joined the Room", async () => {
    const { w, sender } = await livestreamSetup();
    const outsider = w.addSocket({ userId: 99, rooms: [] });

    const ack = await produceVideo(outsider, LIVE_ROOM, randomUUID());

    expect(sender).toBeDefined();
    expect(ack).toEqual({ success: false, error: "Not in room" });
  });
});

describe("camera video end to end through a distribution router", () => {
  async function produceAndConsume(simulcast: boolean) {
    const { w, cluster, sender, watcher } = await livestreamSetup();
    const producerTransportId = await createTransport(
      sender,
      LIVE_ROOM,
      "producer",
    );
    const produced = await produceVideo(
      sender,
      LIVE_ROOM,
      producerTransportId,
      simulcast ? vp8SimulcastRtpParameters() : vp8RtpParameters(),
    );
    const watcherTransportId = await createTransport(
      watcher,
      LIVE_ROOM,
      "consumer",
    );
    const consumed = await consumeVideo(
      watcher,
      cluster,
      LIVE_ROOM,
      watcherTransportId,
      produced.data?.id,
    );
    return {
      w,
      cluster,
      sender,
      watcher,
      producerTransportId,
      watcherTransportId,
      produced,
      consumed,
    };
  }

  it("lets a second client consume the sender's VP8 video", async () => {
    const r = await produceAndConsume(false);

    expect(r.produced.success).toBe(true);
    expect(typeof r.produced.data.id).toBe("string");
    expect(r.sender.events).toContainEqual(
      expect.objectContaining({
        event: "video:newProducer",
        room: LIVE_ROOM,
        data: {
          producerId: r.produced.data.id,
          userId: String(SENDER_ID),
          layers: 1,
        },
      }),
    );

    expect(r.consumed.success).toBe(true);
    expect(r.consumed.data.kind).toBe("video");
    expect(r.consumed.data.producerId).toBe(r.produced.data.id);
    expect(r.cluster.getConsumer(r.consumed.data.id)).toBeDefined();
    expect(new Set(r.cluster.getWorkerPids()).size).toBe(2);

    const resumed = await r.watcher.call("consumer:resume", {
      roomId: LIVE_ROOM,
      consumerId: r.consumed.data.id,
    });
    expect(resumed).toEqual({ success: true });
  });

  it("collapses a 3-layer simulcast send to one consumer encoding", async () => {
    const r = await produceAndConsume(true);

    expect(r.produced.success).toBe(true);
    expect(r.consumed.success).toBe(true);
    expect(r.consumed.data.rtpParameters.encodings).toHaveLength(1);
  });

  it("leaves audio bookkeeping and the sender's client untouched", async () => {
    const r = await produceAndConsume(false);
    expect(r.consumed.success).toBe(true);

    expect(r.cluster.getSourceProducers()).toEqual([]);
    expect(r.cluster.getResumedAudioProducerCount()).toBe(0);
    const legIds = r.cluster.listClientLegs().map((l) => l.streamId);
    expect(legIds).not.toContain(r.produced.data.id);
    expect(legIds).not.toContain(r.consumed.data.id);
    expect(r.sender.client.producers).toEqual(
      new Map([["mic", "preseeded-mic-producer"]]),
    );
    expect(r.sender.client.isSpeaker).toBe(false);
  });

  it("emits video:producerClosed when the producer transport closes", async () => {
    const r = await produceAndConsume(false);
    const producerId = r.produced.data.id as string;

    r.cluster.getTransport(r.producerTransportId)!.close();

    await expect
      .poll(() =>
        r.sender.events.find((e) => e.event === "video:producerClosed"),
      )
      .toMatchObject({
        room: LIVE_ROOM,
        data: { producerId, userId: String(SENDER_ID) },
      });
    expect(r.cluster.getProducer(producerId)).toBeUndefined();
  });
});

describe("video:consume on a non-video producer", () => {
  it("acks Cannot consume for an audio producer id", async () => {
    const { w, cluster, sender, watcher } = await livestreamSetup();
    const producerTransportId = await createTransport(
      sender,
      LIVE_ROOM,
      "producer",
    );
    const watcherTransportId = await createTransport(
      watcher,
      LIVE_ROOM,
      "consumer",
    );
    const audio = await cluster
      .getTransport(producerTransportId)!
      .produce({ kind: "audio", rtpParameters: opusRtpParameters() });
    await cluster.registerProducer(audio);

    const ack = await consumeVideo(
      watcher,
      cluster,
      LIVE_ROOM,
      watcherTransportId,
      audio.id,
    );

    expect(w).toBeDefined();
    expect(ack).toEqual({ success: false, error: "Cannot consume" });
  });
});

async function livestreamWithVideoAndAudio() {
  const s = await livestreamSetup();
  const producerTransportId = await createTransport(
    s.sender,
    LIVE_ROOM,
    "producer",
  );
  const video = await produceVideo(s.sender, LIVE_ROOM, producerTransportId);
  const audio = await s.sender.call("audio:produce", {
    roomId: LIVE_ROOM,
    transportId: producerTransportId,
    kind: "audio",
    rtpParameters: opusRtpParameters(),
  });
  const watcherTransportId = await createTransport(
    s.watcher,
    LIVE_ROOM,
    "consumer",
  );
  expect(video.success).toBe(true);
  expect(audio.success).toBe(true);
  return {
    ...s,
    producerTransportId,
    watcherTransportId,
    videoId: video.data.id as string,
    audioId: audio.data.id as string,
  };
}

function consumeAudio(
  s: FakeSocket,
  cluster: RoomMediaCluster,
  transportId: string,
  producerId: string,
) {
  return s.call("audio:consume", {
    roomId: LIVE_ROOM,
    transportId,
    producerId,
    rtpCapabilities: cluster.router!.rtpCapabilities,
  });
}

describe("audio:consume keeps video off the audio path", () => {
  it("refuses a video producer id with Cannot consume and opens no audio leg", async () => {
    const r = await livestreamWithVideoAndAudio();
    const legsBefore = r.cluster.listClientLegs().length;

    const ack = await consumeAudio(
      r.watcher,
      r.cluster,
      r.watcherTransportId,
      r.videoId,
    );

    expect(ack).toEqual({ success: false, error: Errors.CANNOT_CONSUME });
    expect(r.cluster.listClientLegs()).toHaveLength(legsBefore);
  });

  it("still consumes an audio producer with a client leg, as before", async () => {
    const r = await livestreamWithVideoAndAudio();

    const ack = await consumeAudio(
      r.watcher,
      r.cluster,
      r.watcherTransportId,
      r.audioId,
    );

    expect(ack.success).toBe(true);
    expect(ack.data).toMatchObject({ producerId: r.audioId, kind: "audio" });
    const legIds = r.cluster.listClientLegs().map((l) => l.streamId);
    expect(legIds).toContain(ack.data.id);
  });

  it("still consumes an audio producer the source router cannot see (piped from elsewhere)", async () => {
    const r = await livestreamWithVideoAndAudio();
    const spy = vi.spyOn(r.cluster, "getProducer").mockReturnValue(undefined);

    const ack = await consumeAudio(
      r.watcher,
      r.cluster,
      r.watcherTransportId,
      r.audioId,
    );

    spy.mockRestore();
    expect(ack.success).toBe(true);
    expect(ack.data).toMatchObject({ producerId: r.audioId, kind: "audio" });
  });
});

// Teardown landing between the GATE and the worker request: the real worker
// answers for a transport id it no longer knows.
function closeTransportBefore(
  transport: mediasoup.types.WebRtcTransport,
  method: "produce" | "consume",
): void {
  const original = transport[method].bind(transport) as (o: unknown) => Promise<unknown>;
  vi.spyOn(transport, method).mockImplementation((async (options: unknown) => {
    transport.close();
    return original(options);
  }) as never);
}

describe("video handlers when the transport closes mid-request", () => {
  it("video:produce answers TRANSPORT_NOT_FOUND", async () => {
    const { cluster, sender } = await livestreamSetup();
    const transportId = await createTransport(sender, LIVE_ROOM, "producer");
    closeTransportBefore(
      cluster.getTransport(transportId) as mediasoup.types.WebRtcTransport,
      "produce",
    );

    const ack = await produceVideo(sender, LIVE_ROOM, transportId);

    expect(ack).toEqual({ success: false, error: Errors.TRANSPORT_NOT_FOUND });
    expect(sender.events.some((e) => e.event === "video:newProducer")).toBe(false);
  });

  it("video:consume answers TRANSPORT_NOT_FOUND", async () => {
    const r = await livestreamWithVideoAndAudio();
    closeTransportBefore(
      r.cluster.getTransport(r.watcherTransportId) as mediasoup.types.WebRtcTransport,
      "consume",
    );

    const ack = await consumeVideo(
      r.watcher,
      r.cluster,
      LIVE_ROOM,
      r.watcherTransportId,
      r.videoId,
    );

    expect(ack).toEqual({ success: false, error: Errors.TRANSPORT_NOT_FOUND });
  });
});

describe("audio self mute / unmute keep video off the audio path", () => {
  const mutedEvents = (s: FakeSocket) =>
    s.events.filter((e) => e.event === "seat:userMuted");

  it.each(["audio:selfMute", "audio:selfUnmute"])(
    "%s refuses a video producer id and tells nobody",
    async (event) => {
      const r = await livestreamWithVideoAndAudio();

      const ack = await r.sender.call(event, {
        roomId: LIVE_ROOM,
        producerId: r.videoId,
      });

      expect(ack).toEqual({ success: false, error: Errors.PRODUCER_NOT_FOUND });
      expect(r.cluster.getProducer(r.videoId)!.paused).toBe(false);
      expect(mutedEvents(r.sender)).toEqual([]);
    },
  );

  it("still pauses, then resumes, an audio producer and tells the Room", async () => {
    const r = await livestreamWithVideoAndAudio();
    const payload = { roomId: LIVE_ROOM, producerId: r.audioId };
    const consumed = await consumeAudio(
      r.watcher,
      r.cluster,
      r.watcherTransportId,
      r.audioId,
    );
    const listener = r.cluster.getConsumer(consumed.data.id)!;

    const muted = await r.sender.call("audio:selfMute", payload);
    // mediasoup pauses the piped copy fire-and-forget; let it land before teardown.
    await expect.poll(() => listener.producerPaused).toBe(true);
    const unmuted = await r.sender.call("audio:selfUnmute", payload);
    await expect.poll(() => listener.producerPaused).toBe(false);

    expect(muted).toEqual({ success: true });
    expect(unmuted).toEqual({ success: true });
    expect(r.cluster.getProducer(r.audioId)!.paused).toBe(false);
    expect(mutedEvents(r.sender)).toEqual([
      {
        event: "seat:userMuted",
        via: "nsp.to",
        room: LIVE_ROOM,
        data: { userId: SENDER_ID, isMuted: true, selfMuted: true },
      },
      {
        event: "seat:userMuted",
        via: "nsp.to",
        room: LIVE_ROOM,
        data: { userId: SENDER_ID, isMuted: false, selfMuted: true },
      },
    ]);
  });
});
