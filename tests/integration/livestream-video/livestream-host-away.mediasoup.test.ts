import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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

const ROOM = "1234567";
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

async function setup(opts?: Parameters<typeof createWorld>[0]) {
  setLivestreamFlag(true);
  world = createWorld(opts);
  const cluster = await world.buildCluster(ROOM, "livestream");
  world.setHost(ROOM, HOST_ID);
  const host = world.addSocket({ userId: HOST_ID, rooms: [ROOM] });
  const viewer = world.addSocket({ userId: VIEWER_ID, rooms: [ROOM] });
  return { cluster, host, viewer };
}

async function createTransport(s: FakeSocket, type: "producer" | "consumer"): Promise<string> {
  const ack = await s.call("transport:create", { roomId: ROOM, type });
  expect(ack.success).toBe(true);
  return ack.data.id as string;
}

const sendPicture = (s: FakeSocket, transportId: string) =>
  s.call("video:produce", {
    roomId: ROOM,
    transportId,
    kind: "video",
    rtpParameters: vp8RtpParameters(),
  });
const sendSound = (s: FakeSocket, transportId: string) =>
  s.call("audio:produce", {
    roomId: ROOM,
    transportId,
    kind: "audio",
    rtpParameters: opusRtpParameters(),
  });

/** What the app does after a phone call: a second mic on the transport of the first. */
const replaceSound = (s: FakeSocket, transportId: string) =>
  s.call("audio:produce", {
    roomId: ROOM,
    transportId,
    kind: "audio",
    rtpParameters: { ...opusRtpParameters(), mid: "2", encodings: [{ ssrc: 44444444 }] },
  });

/** Sound and picture on one transport, as the app sends them. */
async function goLive(s: FakeSocket) {
  const transportId = await createTransport(s, "producer");
  const sound = await sendSound(s, transportId);
  const picture = await sendPicture(s, transportId);
  expect([sound.success, picture.success]).toEqual([true, true]);
  return {
    transportId,
    soundId: sound.data.id as string,
    pictureId: picture.data.id as string,
  };
}

const pause = (s: FakeSocket) => s.call("video:pause", { roomId: ROOM });
const resume = (s: FakeSocket) => s.call("video:resume", { roomId: ROOM });
const closePicture = (s: FakeSocket, producerId: string) =>
  s.call("video:closeProducer", { roomId: ROOM, producerId });

const awaySends = () =>
  world.timeline.map((e) => e.event).filter((event) => event.startsWith("room:host"));
const isAway = () => world.hostAway.statusOf(ROOM).hostAway !== null;

describe("video:pause and video:resume", () => {
  it("a Viewer's consumer on a distribution router sees the pause and the resume", async () => {
    const { cluster, host, viewer } = await setup();
    const { pictureId } = await goLive(host);
    const consumed = await viewer.call("video:consume", {
      roomId: ROOM,
      transportId: await createTransport(viewer, "consumer"),
      producerId: pictureId,
      rtpCapabilities: cluster.router!.rtpCapabilities,
    });
    const consumer = cluster.getConsumer(consumed.data.id)!;
    expect(consumer.producerPaused).toBe(false);

    expect(await pause(host)).toEqual({ success: true });
    await expect.poll(() => consumer.producerPaused).toBe(true);
    expect(isAway()).toBe(true);

    expect(await resume(host)).toEqual({ success: true });
    await expect.poll(() => consumer.producerPaused).toBe(false);
    expect(isAway()).toBe(false);
    expect(awaySends()).toEqual(["room:hostAway", "room:hostBack"]);
  });

  it("both can be repeated", async () => {
    const { host } = await setup();
    await goLive(host);

    const acks = [await resume(host), await pause(host), await pause(host), await resume(host), await resume(host)];

    expect(acks).toEqual(Array(5).fill({ success: true }));
    expect(awaySends()).toEqual(["room:hostAway", "room:hostBack"]);
  });

  it("the sound is not touched", async () => {
    const { cluster, host } = await setup();
    const { soundId } = await goLive(host);

    await pause(host);

    expect(cluster.getProducer(soundId)).toMatchObject({ paused: false, closed: false });
  });

  it("works after the flag is flipped off mid-live", async () => {
    const { host } = await setup();
    await goLive(host);
    setLivestreamFlag(false);

    expect(await pause(host)).toEqual({ success: true });
    expect(await resume(host)).toEqual({ success: true });
  });

  it.each(["video:pause", "video:resume"])("%s without an open picture: refused, no absence", async (event) => {
    const { host, viewer } = await setup();
    const { pictureId } = await goLive(host);
    const refused = { success: false, error: Errors.PRODUCER_NOT_FOUND };

    expect(await viewer.call(event, { roomId: ROOM })).toEqual(refused);
    await closePicture(host, pictureId);
    expect(await host.call(event, { roomId: ROOM })).toEqual(refused);

    expect(awaySends()).toEqual([]);
  });

  it("a caller outside the Room is refused", async () => {
    await setup();
    const outsider = world.addSocket({ userId: HOST_ID, socketId: "outside" });

    expect(await pause(outsider)).toEqual({ success: false, error: Errors.NOT_IN_ROOM });
  });

  it("a pause overtaken by a new picture does not touch the new one", async () => {
    const { cluster, host } = await setup();
    const { pictureId } = await goLive(host);
    const nextTransport = await createTransport(host, "producer");
    const old = cluster.getProducer(pictureId)!;
    const pauseOnWorker = old.pause.bind(old);
    vi.spyOn(old, "pause").mockImplementation(async () => {
      await pauseOnWorker();
      expect((await sendPicture(host, nextTransport)).success).toBe(true);
    });

    expect(await pause(host)).toEqual({ success: false, error: Errors.PRODUCER_NOT_FOUND });

    expect(isAway()).toBe(false);
  });

  it("a picture that closes while the worker pauses it reads as not found", async () => {
    const { cluster, host } = await setup();
    const { transportId } = await goLive(host);

    const ack = pause(host);
    cluster.getTransport(transportId)!.close();

    expect(await ack).toEqual({ success: false, error: Errors.PRODUCER_NOT_FOUND });
  });
});

describe("a Host who stops sending", () => {
  it("away once sound and picture are both closed, not before", async () => {
    const { cluster, host } = await setup();
    const { pictureId, soundId } = await goLive(host);

    await closePicture(host, pictureId);
    expect(awaySends()).toEqual([]);
    cluster.getProducer(soundId)!.close();

    expect(awaySends()).toEqual(["room:hostAway"]);
  });

  it("a lost connection starts it once", async () => {
    const { cluster, host } = await setup();
    const { transportId } = await goLive(host);

    cluster.getTransport(transportId)!.close();

    expect(awaySends()).toEqual(["room:hostAway"]);
    expect(world.hostAway.statusOf(ROOM).hostLive).toBe(true);
  });

  it("sound in the preview, closed again, starts nothing", async () => {
    const { cluster, host } = await setup();
    const transportId = await createTransport(host, "producer");
    await sendSound(host, transportId);

    cluster.getTransport(transportId)!.close();

    expect(awaySends()).toEqual([]);
    expect(world.hostAway.statusOf(ROOM)).toEqual({ hostLive: false, hostAway: null });
  });

  it("a mic replaced on the same transport while the camera is off does not start it", async () => {
    const { cluster, host } = await setup({ awayTimeoutMs: 50 });
    const { transportId, soundId, pictureId } = await goLive(host);
    await closePicture(host, pictureId);

    const next = await replaceSound(host, transportId);

    expect(next.success).toBe(true);
    expect(cluster.getProducer(soundId)?.closed).toBe(true);
    expect(awaySends()).toEqual([]);
    expect(isAway()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(world.closeRoom).not.toHaveBeenCalled();

    // The new mic counts like any other: its end is noticed.
    cluster.getProducer(next.data.id)!.close();
    expect(awaySends()).toEqual(["room:hostAway"]);
  });

  it("a replacement mic that fails to register starts it, but not before it failed", async () => {
    const { cluster, host } = await setup();
    const { transportId, pictureId } = await goLive(host);
    await closePicture(host, pictureId);
    const awayWhileRegistering: boolean[] = [];
    vi.spyOn(cluster, "registerProducer").mockImplementationOnce(async () => {
      awayWhileRegistering.push(isAway());
      throw new Error("pipe failed");
    });

    expect((await replaceSound(host, transportId)).success).toBe(false);

    expect(awayWhileRegistering).toEqual([false]);
    expect(awaySends()).toEqual(["room:hostAway"]);
  });

  it("a Viewer's transport closing starts nothing", async () => {
    const { cluster, host, viewer } = await setup();
    await goLive(host);

    cluster.getTransport(await createTransport(viewer, "consumer"))!.close();

    expect(awaySends()).toEqual([]);
  });

  it("a camera swap without sound does not start it", async () => {
    const { host } = await setup();
    await sendPicture(host, await createTransport(host, "producer"));

    const second = await sendPicture(host, await createTransport(host, "producer"));

    expect(second.success).toBe(true);

    expect(world.timeline.map((e) => e.event)).toEqual([
      "video:newProducer",
      "video:newProducer",
      "video:producerClosed",
    ]);
  });

  it("a stale connection dying while the newer one sends does not start it", async () => {
    const { cluster, host } = await setup();
    const stale = await goLive(host);
    const newer = world.addSocket({ userId: HOST_ID, rooms: [ROOM], socketId: "host-2" });
    await goLive(newer);

    cluster.getTransport(stale.transportId)!.close();

    expect(awaySends()).toEqual([]);
  });

  it("a new picture ends it, after the Room heard of the picture; sound alone does not", async () => {
    const { cluster, host } = await setup();
    const { transportId } = await goLive(host);
    cluster.getTransport(transportId)!.close();
    world.timeline.length = 0;

    const next = await createTransport(host, "producer");
    await sendSound(host, next);
    expect(isAway()).toBe(true);
    await sendPicture(host, next);

    expect(isAway()).toBe(false);
    expect(world.timeline.map((e) => e.event).filter((e) => !e.startsWith("audio:"))).toEqual([
      "video:newProducer",
      "room:hostBack",
    ]);
  });

  it("a refused picture does not end it, nor start a live", async () => {
    const { cluster, host } = await setup();
    world.setGoLiveVerdict({ allowed: false, code: "nope" });
    const other = await createTransport(host, "producer");
    await sendPicture(host, other);
    expect(world.hostAway.statusOf(ROOM).hostLive).toBe(false);
    expect(world.saveStart).not.toHaveBeenCalled();

    world.setGoLiveVerdict({ allowed: true, code: null });
    const { transportId } = await goLive(host);
    expect(world.saveStart).toHaveBeenCalledExactlyOnceWith(ROOM, expect.any(Number));
    cluster.getTransport(transportId)!.close();
    world.setSeat(ROOM, HOST_ID, null);
    expect(await sendPicture(host, other)).toEqual({ success: false, error: Errors.NOT_HOST });

    expect(isAway()).toBe(true);
  });

  it("a picture that died during the last Seat check is not announced", async () => {
    const { cluster, host } = await setup();
    const first = await goLive(host);
    await closePicture(host, first.pictureId);
    const transportId = await createTransport(host, "producer");
    world.timeline.length = 0;
    world.seatRepository.getUserSeat
      .mockImplementationOnce(async () => 0)
      .mockImplementationOnce(async () => {
        cluster.getTransport(transportId)!.close();
        cluster.getTransport(first.transportId)!.close();
        return 0;
      });

    const ack = await sendPicture(host, transportId);

    expect(ack).toEqual({ success: false, error: Errors.TRANSPORT_NOT_FOUND });
    expect(world.timeline.map((e) => e.event)).not.toContain("video:newProducer");
    expect(isAway()).toBe(true);
  });

  it("the Room closes at the end of the window", async () => {
    const { cluster, host } = await setup({ awayTimeoutMs: 50 });
    const { transportId } = await goLive(host);

    cluster.getTransport(transportId)!.close();

    await expect.poll(() => world.closeRoom.mock.calls).toEqual([[ROOM, "host_away_timeout"]]);
  });

  it("a cluster that closes after its Room was forgotten starts nothing", async () => {
    const { cluster, host } = await setup();
    await goLive(host);

    world.hostAway.close(ROOM);
    await cluster.close();

    expect(awaySends()).toEqual([]);
  });
});
