import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import { LARAVEL_LOOKUP_TIMEOUT_MS } from "@src/integrations/laravel/room-facts.js";
import { Errors } from "@src/shared/errors.js";
import { closeAllUserProducers } from "@src/shared/producer-cleanup.js";
import {
  createWorld,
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

async function createTransport(
  s: FakeSocket,
  roomId: string,
  type: "producer" | "consumer",
): Promise<string> {
  const ack = await s.call("transport:create", { roomId, type });
  expect(ack.success).toBe(true);
  return ack.data.id as string;
}

async function produce(s: FakeSocket, roomId: string) {
  const transportId = await createTransport(s, roomId, "producer");
  return s.call("video:produce", {
    roomId,
    transportId,
    kind: "video",
    rtpParameters: vp8RtpParameters(),
  });
}

function videoEvents(s: FakeSocket) {
  return s.events
    .filter((e) => e.event.startsWith("video:"))
    .map((e) => ({ event: e.event, producerId: (e.data as { producerId: string }).producerId }));
}

function expectNoPicture(cluster: RoomMediaCluster, host: FakeSocket) {
  expect(cluster.getVideoProducerIdOf(HOST_ID)).toBeNull();
  expect(host.events.some((e) => e.event === "video:newProducer")).toBe(false);
}

describe("video:produce Host gate", () => {
  it("lets the Host publish and a Viewer consume", async () => {
    const { cluster, host, viewer } = await setup();

    const produced = await produce(host, LIVE_ROOM);
    const transportId = await createTransport(viewer, LIVE_ROOM, "consumer");
    const consumed = await viewer.call("video:consume", {
      roomId: LIVE_ROOM,
      transportId,
      producerId: produced.data?.id,
      rtpCapabilities: cluster.router!.rtpCapabilities,
    });

    expect(produced.success).toBe(true);
    expect(cluster.getVideoProducerIdOf(HOST_ID)).toBe(produced.data.id);
    expect(consumed.success).toBe(true);
    expect(consumed.data).toMatchObject({ producerId: produced.data.id, kind: "video" });
  });

  it("refuses an Audio Room with not_livestream_room", async () => {
    const { cluster, host } = await setup("audio");

    const ack = await produce(host, AUDIO_ROOM);

    expect(ack).toEqual({ success: false, error: Errors.NOT_LIVESTREAM_ROOM });
    expectNoPicture(cluster, host);
  });

  it("refuses a non-owner with not_host and never asks the Go Live lookup", async () => {
    const { w, cluster, viewer } = await setup();
    w.setSeat(LIVE_ROOM, VIEWER_ID, 0);

    const ack = await produce(viewer, LIVE_ROOM);

    expect(ack).toEqual({ success: false, error: Errors.NOT_HOST });
    expect(w.laravel.getGoLiveVerdict).not.toHaveBeenCalled();
    expect(cluster.getVideoProducerIdOf(VIEWER_ID)).toBeNull();
  });

  it.each([
    ["on another Seat", 3],
    ["not seated", null],
  ])("refuses the owner %s with not_host", async (_n, seatIndex) => {
    const { w, cluster, host } = await setup();
    w.setSeat(LIVE_ROOM, HOST_ID, seatIndex);

    const ack = await produce(host, LIVE_ROOM);

    expect(ack).toEqual({ success: false, error: Errors.NOT_HOST });
    expectNoPicture(cluster, host);
  });

  it("fails closed when the owner lookup throws", async () => {
    const { w, cluster, host } = await setup();
    w.setOwner(LIVE_ROOM, new Error("Laravel down"));

    const ack = await produce(host, LIVE_ROOM);

    expect(ack).toEqual({ success: false, error: "Authorization check failed" });
    expectNoPicture(cluster, host);
  });
});

describe("video:produce Go Live lookup", () => {
  it("passes a refusal's code through unchanged", async () => {
    const { w, cluster, host } = await setup();
    w.setGoLiveVerdict({ allowed: false, code: "some_future_code" });

    const ack = await produce(host, LIVE_ROOM);

    expect(ack).toEqual({ success: false, error: "some_future_code" });
    expectNoPicture(cluster, host);
  });

  it("refuses with go_live_check_failed when the lookup throws", async () => {
    const { w, cluster, host } = await setup();
    w.setGoLiveVerdict(new Error("Go Live lookup failed: status 404"));

    const ack = await produce(host, LIVE_ROOM);

    expect(ack).toEqual({ success: false, error: Errors.GO_LIVE_CHECK_FAILED });
    expectNoPicture(cluster, host);
  });

  it("asks once per socket, and again for a second socket", async () => {
    const { w, host } = await setup();

    const first = await produce(host, LIVE_ROOM);
    const second = await produce(host, LIVE_ROOM);
    expect(w.laravel.getGoLiveVerdict).toHaveBeenCalledTimes(1);
    expect(w.laravel.getGoLiveVerdict).toHaveBeenCalledWith(
      LIVE_ROOM,
      String(HOST_ID),
      LARAVEL_LOOKUP_TIMEOUT_MS,
    );

    const otherSocket = w.addSocket({
      userId: HOST_ID,
      rooms: [LIVE_ROOM],
      socketId: "socket-host-2",
    });
    const third = await produce(otherSocket, LIVE_ROOM);

    expect([first.success, second.success, third.success]).toEqual([true, true, true]);
    expect(w.laravel.getGoLiveVerdict).toHaveBeenCalledTimes(2);
  });
});

describe("video:produce re-publish", () => {
  it("replaces the Host's producer, announcing the new one before closing the old", async () => {
    const { cluster, host } = await setup();

    const first = await produce(host, LIVE_ROOM);
    const second = await produce(host, LIVE_ROOM);
    const oldId = first.data.id as string;
    const newId = second.data.id as string;

    expect(second.success).toBe(true);
    expect(cluster.getVideoProducerIdOf(HOST_ID)).toBe(newId);
    expect(cluster.isVideoProducer(newId)).toBe(true);
    expect(cluster.isVideoProducer(oldId)).toBe(false);
    expect(videoEvents(host)).toEqual([
      { event: "video:newProducer", producerId: oldId },
      { event: "video:newProducer", producerId: newId },
      { event: "video:producerClosed", producerId: oldId },
    ]);
  });
});

describe("video:produce when registering the producer fails", () => {
  it.each([
    [
      "a closed-transport error",
      () => Object.assign(new Error("x"), { name: "InvalidStateError" }),
      Errors.TRANSPORT_NOT_FOUND,
    ],
    ["a plain error", () => new Error("pipe failed"), "Internal server error"],
  ])("answers for %s", async (_n, makeError, expected) => {
    const { cluster, host } = await setup();
    const spy = vi
      .spyOn(cluster, "registerVideoProducer")
      .mockRejectedValueOnce(makeError());

    const ack = await produce(host, LIVE_ROOM);

    spy.mockRestore();
    expect(ack).toEqual({ success: false, error: expected });
    expectNoPicture(cluster, host);
  });
});

describe("video:closeProducer", () => {
  it("closes the caller's own producer and tells the Room", async () => {
    const { cluster, host } = await setup();
    const produced = await produce(host, LIVE_ROOM);
    const producerId = produced.data.id as string;

    const ack = await host.call("video:closeProducer", { roomId: LIVE_ROOM, producerId });

    expect(ack).toEqual({ success: true });
    expect(cluster.getVideoProducerIdOf(HOST_ID)).toBeNull();
    await expect
      .poll(() => host.events.find((e) => e.event === "video:producerClosed"))
      .toMatchObject({ room: LIVE_ROOM, data: { producerId, userId: String(HOST_ID) } });
  });

  it("refuses another user's producer", async () => {
    const { cluster, host, viewer } = await setup();
    const produced = await produce(host, LIVE_ROOM);

    const ack = await viewer.call("video:closeProducer", {
      roomId: LIVE_ROOM,
      producerId: produced.data.id,
    });

    expect(ack).toEqual({ success: false, error: "Not your producer" });
    expect(cluster.getVideoProducerIdOf(HOST_ID)).toBe(produced.data.id);
  });

  it("refuses an unknown producer id", async () => {
    const { host } = await setup();

    const ack = await host.call("video:closeProducer", {
      roomId: LIVE_ROOM,
      producerId: randomUUID(),
    });

    expect(ack).toEqual({ success: false, error: "Producer not found" });
  });

  it("refuses an Audio Room with not_livestream_room", async () => {
    const { host } = await setup("audio");

    const ack = await host.call("video:closeProducer", {
      roomId: AUDIO_ROOM,
      producerId: randomUUID(),
    });

    expect(ack).toEqual({ success: false, error: Errors.NOT_LIVESTREAM_ROOM });
  });
});

describe("kick and seat-lock close the Host's picture", () => {
  it("closeAllUserProducers closes the video producer and tells the Room", async () => {
    const { cluster, host } = await setup();
    const produced = await produce(host, LIVE_ROOM);
    const producerId = produced.data.id as string;

    closeAllUserProducers(
      { producers: new Map(), isSpeaker: false },
      HOST_ID,
      LIVE_ROOM,
      cluster,
    );

    expect(cluster.getVideoProducerIdOf(HOST_ID)).toBeNull();
    expect(cluster.isVideoProducer(producerId)).toBe(false);
    await expect
      .poll(() => host.events.find((e) => e.event === "video:producerClosed"))
      .toMatchObject({ room: LIVE_ROOM, data: { producerId, userId: String(HOST_ID) } });
  });
});
