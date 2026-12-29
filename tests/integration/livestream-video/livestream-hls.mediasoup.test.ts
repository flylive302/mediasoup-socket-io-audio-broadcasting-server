import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  createWorld,
  opusRtpParameters,
  restoreLivestreamFlags,
  setLivestreamFlag,
  startWorkers,
  stopWorkers,
  vp8RtpParameters,
  type FakeSocket,
  type World,
} from "./harness.js";

const ROOM = "1234567";
const HOST_ID = 42;
const VIEWER = "viewer-hls";

let world: World;

beforeAll(async () => {
  await startWorkers();
});
afterAll(() => stopWorkers());
afterEach(async () => {
  await world?.closeAll();
  restoreLivestreamFlags();
});

/** A live Host, one HLS Viewer and one WebRTC Viewer; the stream plays. */
async function setup({ hlsEnabled = true } = {}) {
  setLivestreamFlag(true);
  world = createWorld({ hlsEnabled });
  const cluster = await world.buildCluster(ROOM, "livestream");
  world.setHost(ROOM, HOST_ID);
  const host = world.addSocket({ userId: HOST_ID, rooms: [ROOM] });
  const viewer = world.addSocket({ userId: 77, rooms: [ROOM], socketId: VIEWER });
  const webrtc = world.addSocket({ userId: 78, rooms: [ROOM] });
  const transportId = await transport(host, "producer");
  const sound = await host.call("audio:produce", {
    roomId: ROOM, transportId, kind: "audio", rtpParameters: opusRtpParameters(),
  });
  const picture = await host.call("video:produce", {
    roomId: ROOM, transportId, kind: "video", rtpParameters: vp8RtpParameters(),
  });
  expect([sound.success, picture.success]).toEqual([true, true]);

  world.hls.addViewer(ROOM, VIEWER);
  await world.hls.whenIdle();
  world.packagers[0]?.goLive();
  const caps = cluster.router!.rtpCapabilities;
  return { cluster, host, viewer, webrtc, caps, transportId, soundId: sound.data.id, pictureId: picture.data.id };
}

async function transport(s: FakeSocket, type: "producer" | "consumer"): Promise<string> {
  const ack = await s.call("transport:create", { roomId: ROOM, type });
  return ack.data.id as string;
}

/** The sends that matter here, in order: [event, URL or room]. */
const sends = () =>
  world.timeline.flatMap(({ event, data, room }) => {
    if (event === "room:playbackChanged") {
      const { playback } = data as { playback: { hlsUrl: string | null } };
      return [[event, room, playback.hlsUrl]];
    }
    return /^room:host|^packager/.test(event) ? [[event]] : [];
  });

describe("an HLS Viewer consumes nothing", () => {
  it("sound and picture are refused; a WebRTC Viewer of the same Room gets both", async () => {
    const { viewer, webrtc, caps, soundId, pictureId } = await setup();
    const ask = async (s: FakeSocket) => {
      const transportId = await transport(s, "consumer");
      const base = { roomId: ROOM, transportId, rtpCapabilities: caps };
      return [
        await s.call("audio:consume", { ...base, producerId: soundId }),
        await s.call("video:consume", { ...base, producerId: pictureId }),
      ];
    };

    for (const ack of await ask(viewer)) {
      expect(ack).toEqual({ success: false, error: "Cannot consume" });
    }
    for (const ack of await ask(webrtc)) expect(ack.success).toBe(true);
  });

  it.each([
    ["auto", "wifi", "high"],
    ["low", "wifi", "low"],
    ["audio_only", "cellular", "audio_only"],
  ])("video:setQuality %s on %s is answered with %s, with no consumer behind it", async (choice, network, applied) => {
    const { viewer } = await setup();

    const ack = await viewer.call("video:setQuality", {
      roomId: ROOM, consumerId: randomUUID(), choice, network,
    });

    expect(ack).toEqual({ success: true, data: { applied } });
  });
});

describe("the playlist follows the Host", () => {
  it("the packager gets the Host's own picture and mic, and only HLS Viewers are told", async () => {
    const { soundId, pictureId } = await setup();

    expect(world.packagers[0]!.inputs).toEqual({ videoProducerId: pictureId, audioProducerId: soundId });
    expect(sends()).toEqual([["room:playbackChanged", VIEWER, world.packagers[0]!.url]]);
  });

  it("away: null first, then the stop. Back: a new packager with a new URL", async () => {
    const { host } = await setup();
    world.timeline.length = 0;

    await host.call("video:pause", { roomId: ROOM });
    await world.hls.whenIdle();
    expect(sends()).toEqual([
      ["room:hostAway"],
      ["room:playbackChanged", VIEWER, null],
      ["packager stopped"],
    ]);

    world.timeline.length = 0;
    await host.call("video:resume", { roomId: ROOM });
    await world.hls.whenIdle();
    world.packagers[1]!.goLive();
    expect(world.packagers[1]!.url).not.toBe(world.packagers[0]!.url);
    expect(sends()).toEqual([
      ["room:hostBack"],
      ["room:playbackChanged", VIEWER, world.packagers[1]!.url],
    ]);
  });

  it("the Host's connection dies: the same order", async () => {
    const { cluster, transportId } = await setup();
    world.timeline.length = 0;

    cluster.getTransport(transportId)!.close();
    await world.hls.whenIdle();

    expect(sends()).toContainEqual(["room:playbackChanged", VIEWER, null]);
    expect(sends().at(-1)).toEqual(["packager stopped"]);
    expect(world.packagers.every((p) => !p.running)).toBe(true);
  });
});

describe("audio:selfMute", () => {
  it("while a packager runs, the Host's sound keeps flowing, and the Room still hears of the mute", async () => {
    const { cluster, host, soundId } = await setup();

    expect(await host.call("audio:selfMute", { roomId: ROOM, producerId: soundId })).toEqual({ success: true });

    expect(cluster.getProducer(soundId)!.paused).toBe(false);
    expect(world.timeline.map((e) => e.event)).toContain("seat:userMuted");
  });

  it("tier off: the producer is paused as ever, and no packager was made", async () => {
    const { cluster, host, soundId } = await setup({ hlsEnabled: false });

    await host.call("audio:selfMute", { roomId: ROOM, producerId: soundId });

    expect(cluster.getProducer(soundId)!.paused).toBe(true);
    expect(world.packagers).toEqual([]);
  });
});
