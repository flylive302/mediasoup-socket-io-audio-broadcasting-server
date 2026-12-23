import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import { Errors } from "@src/shared/errors.js";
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

afterEach(async () => {
  vi.restoreAllMocks();
  await world?.closeAll();
  restoreLivestreamFlags();
});

async function setup(kind: "livestream" | "audio" = "livestream") {
  setLivestreamFlag(true);
  world = createWorld();
  const roomId = kind === "livestream" ? LIVE_ROOM : AUDIO_ROOM;
  const cluster = await world.buildCluster(roomId, kind);
  world.setHost(roomId, HOST_ID);
  const host = world.addSocket({ userId: HOST_ID, rooms: [roomId] });
  const viewer = world.addSocket({ userId: VIEWER_ID, rooms: [roomId] });
  return { w: world, cluster, host, viewer, roomId };
}

async function createProducerTransport(s: FakeSocket, roomId: string): Promise<string> {
  const ack = await s.call("transport:create", { roomId, type: "producer" });
  expect(ack.success).toBe(true);
  return ack.data.id as string;
}

function produceAudio(s: FakeSocket, roomId: string, transportId: string) {
  return s.call("audio:produce", {
    roomId,
    transportId,
    kind: "audio",
    rtpParameters: opusRtpParameters(),
  });
}

function produceVideo(s: FakeSocket, roomId: string, transportId: string) {
  return s.call("video:produce", {
    roomId,
    transportId,
    kind: "video",
    rtpParameters: vp8RtpParameters(),
  });
}

/** Runs `during` once the next transport.produce has resolved, before the handler resumes. */
function afterNextProduce(cluster: RoomMediaCluster, transportId: string, during: () => void) {
  const transport = cluster.getTransport(transportId)!;
  const original = transport.produce.bind(transport);
  vi.spyOn(transport, "produce").mockImplementationOnce(async (options) => {
    const producer = await original(options);
    during();
    return producer;
  });
}

function videoEvents(s: FakeSocket) {
  return s.events
    .filter((e) => e.event.startsWith("video:"))
    .map((e) => ({ event: e.event, producerId: (e.data as { producerId: string }).producerId }));
}

describe("audio:produce in a Livestream Room", () => {
  it("refuses a Viewer with not_host and creates no producer", async () => {
    const { cluster, viewer } = await setup();
    const transportId = await createProducerTransport(viewer, LIVE_ROOM);
    const produceSpy = vi.spyOn(cluster.getTransport(transportId)!, "produce");

    const ack = await produceAudio(viewer, LIVE_ROOM, transportId);

    expect(ack).toEqual({ success: false, error: Errors.NOT_HOST });
    expect(produceSpy).not.toHaveBeenCalled();
  });

  it("refuses the owner off Seat 0 with not_host", async () => {
    const { w, host } = await setup();
    w.setSeat(LIVE_ROOM, HOST_ID, 3);
    const transportId = await createProducerTransport(host, LIVE_ROOM);

    const ack = await produceAudio(host, LIVE_ROOM, transportId);

    expect(ack).toEqual({ success: false, error: Errors.NOT_HOST });
  });

  it("lets the Host produce audio", async () => {
    const { host } = await setup();
    const transportId = await createProducerTransport(host, LIVE_ROOM);

    const ack = await produceAudio(host, LIVE_ROOM, transportId);

    expect(ack.success).toBe(true);
    expect(typeof ack.data.id).toBe("string");
  });
});

describe("audio:produce in an Audio Room", () => {
  it("lets a seated non-owner off Seat 0 produce with no owner or Host-seat read", async () => {
    const { w, viewer } = await setup("audio");
    Object.assign(w.seatRepository, { readSeatHeld: async () => "held" });
    const transportId = await createProducerTransport(viewer, AUDIO_ROOM);

    const ack = await produceAudio(viewer, AUDIO_ROOM, transportId);

    expect(ack.success).toBe(true);
    expect(w.laravel.getRoomData).not.toHaveBeenCalled();
    expect(w.seatRepository.getUserSeat).not.toHaveBeenCalled();
  });
});

describe("video:produce re-checks the Host after produce resolves", () => {
  it("closes the new producer when the Host lost Seat 0 meanwhile", async () => {
    const { w, cluster, host } = await setup();
    const transportId = await createProducerTransport(host, LIVE_ROOM);
    afterNextProduce(cluster, transportId, () => w.setSeat(LIVE_ROOM, HOST_ID, null));

    const ack = await produceVideo(host, LIVE_ROOM, transportId);

    expect(ack).toEqual({ success: false, error: Errors.NOT_HOST });
    expect(cluster.getVideoProducerIdOf(HOST_ID)).toBeNull();
    expect(videoEvents(host)).toEqual([]);
  });

  it("closes the new producer when the Host's socket left the Room meanwhile", async () => {
    const { cluster, host } = await setup();
    const transportId = await createProducerTransport(host, LIVE_ROOM);
    afterNextProduce(cluster, transportId, () => host.socket.rooms.delete(LIVE_ROOM));

    const ack = await produceVideo(host, LIVE_ROOM, transportId);

    expect(ack).toEqual({ success: false, error: Errors.NOT_HOST });
    expect(cluster.getVideoProducerIdOf(HOST_ID)).toBeNull();
    expect(videoEvents(host)).toEqual([]);
  });

  it("on a re-publish, closes both the new and the displaced producer", async () => {
    const { w, cluster, host } = await setup();
    const transportId = await createProducerTransport(host, LIVE_ROOM);
    const first = await produceVideo(host, LIVE_ROOM, transportId);
    const oldId = first.data.id as string;
    // A fresh transport, as a client re-publishes: one transport refuses a repeated SSRC.
    const secondTransportId = await createProducerTransport(host, LIVE_ROOM);
    afterNextProduce(cluster, secondTransportId, () => w.setSeat(LIVE_ROOM, HOST_ID, null));

    const second = await produceVideo(host, LIVE_ROOM, secondTransportId);

    expect(second).toEqual({ success: false, error: Errors.NOT_HOST });
    expect(cluster.getVideoProducerIdOf(HOST_ID)).toBeNull();
    expect(cluster.isVideoProducer(oldId)).toBe(false);
    await expect.poll(() => videoEvents(host)).toEqual([
      { event: "video:newProducer", producerId: oldId },
      { event: "video:producerClosed", producerId: oldId },
    ]);
  });
});
