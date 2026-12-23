import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as mediasoup from "mediasoup";
import type { RoomKind } from "@src/integrations/laravelClient.js";
import { Errors } from "@src/shared/errors.js";
import { logger } from "@src/infrastructure/logger.js";
import { __resetDedupe } from "@src/infrastructure/sentry/dedupe.js";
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
} from "../livestream-video/harness.js";

const ROOM = "1234567";
const HOST_ID = 42;
const VIEWER_ID = 77;
const OTHER_ID = 88;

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
  __resetDedupe();
  vi.restoreAllMocks();
});

async function createTransport(s: FakeSocket, type: "producer" | "consumer"): Promise<string> {
  const ack = await s.call("transport:create", { roomId: ROOM, type });
  expect(ack.success).toBe(true);
  return ack.data.id as string;
}

// A Host on Seat 0 with a mic (and, in a Livestream Room, a picture); one Viewer in the Room.
async function liveRoom(kind: RoomKind) {
  setLivestreamFlag(true);
  world = createWorld();
  const cluster = await world.buildCluster(ROOM, kind);
  world.setHost(ROOM, HOST_ID);
  Object.assign(world.seatRepository, { readSeatHeld: async () => "held" });
  const host = world.addSocket({ userId: HOST_ID, rooms: [ROOM] });
  const viewer = world.addSocket({ userId: VIEWER_ID, rooms: [ROOM] });
  const sendId = await createTransport(host, "producer");
  const mic = await host.call("audio:produce", {
    roomId: ROOM,
    transportId: sendId,
    kind: "audio",
    rtpParameters: opusRtpParameters(),
  });
  expect(mic.success).toBe(true);
  let videoProducerId: string | undefined;
  if (kind === "livestream") {
    const picture = await host.call("video:produce", {
      roomId: ROOM,
      transportId: sendId,
      kind: "video",
      rtpParameters: vp8RtpParameters(),
    });
    expect(picture.success).toBe(true);
    videoProducerId = picture.data.id as string;
  }
  return { cluster, viewer, micId: mic.data.id as string, videoProducerId };
}

async function consume(
  s: FakeSocket,
  cluster: Awaited<ReturnType<typeof liveRoom>>["cluster"],
  event: "audio:consume" | "video:consume",
  producerId: string,
): Promise<mediasoup.types.Consumer> {
  const recvId = s.client.transports.size
    ? [...s.client.transports.keys()][0]!
    : await createTransport(s, "consumer");
  const ack = await s.call(event, {
    roomId: ROOM,
    transportId: recvId,
    producerId,
    rtpCapabilities: cluster.router!.rtpCapabilities,
  });
  expect(ack.success).toBe(true);
  return cluster.getConsumer(ack.data.id as string)!;
}

const resume = (s: FakeSocket, consumerId: string, roomId = ROOM) =>
  s.call("consumer:resume", { roomId, consumerId });

const notFound = { success: false, error: Errors.CONSUMER_NOT_FOUND };

describe("consumer:resume by the consumer's owner", () => {
  it.each(["audio", "livestream"] as const)("resumes its own audio consumer in a %s Room", async (kind) => {
    const { cluster, viewer, micId } = await liveRoom(kind);
    const audio = await consume(viewer, cluster, "audio:consume", micId);
    expect(audio.paused).toBe(true);

    expect(await resume(viewer, audio.id)).toEqual({ success: true });
    expect(audio.paused).toBe(false);
  });

  it("resumes its own video consumer", async () => {
    const { cluster, viewer, videoProducerId } = await liveRoom("livestream");
    const video = await consume(viewer, cluster, "video:consume", videoProducerId!);

    expect(await resume(viewer, video.id)).toEqual({ success: true });
    expect(video.paused).toBe(false);
  });
});

describe("consumer:resume GATE", () => {
  it("refuses another user's consumer and leaves it paused", async () => {
    const { cluster, viewer, micId } = await liveRoom("audio");
    const other = world.addSocket({ userId: OTHER_ID, rooms: [ROOM] });
    const theirs = await consume(other, cluster, "audio:consume", micId);

    expect(await resume(viewer, theirs.id)).toEqual(notFound);
    expect(theirs.paused).toBe(true);
  });

  it("refuses the same user's consumer on another socket", async () => {
    const { cluster, viewer, videoProducerId } = await liveRoom("livestream");
    const secondTab = world.addSocket({
      userId: VIEWER_ID,
      rooms: [ROOM],
      socketId: "socket-77-b",
    });
    const theirs = await consume(secondTab, cluster, "video:consume", videoProducerId!);

    expect(await resume(viewer, theirs.id)).toEqual(notFound);
    expect(theirs.paused).toBe(true);
  });

  it("refuses its own consumer once the socket is no longer in the Room", async () => {
    const { cluster, viewer, micId } = await liveRoom("audio");
    const audio = await consume(viewer, cluster, "audio:consume", micId);
    viewer.socket.rooms.delete(ROOM);

    expect(await resume(viewer, audio.id)).toEqual(notFound);
    expect(audio.paused).toBe(true);
  });

  it("refuses an unknown consumer id", async () => {
    const { viewer } = await liveRoom("audio");

    expect(await resume(viewer, randomUUID())).toEqual(notFound);
  });

  it("refuses a consumer without appData.transportId, without throwing", async () => {
    const { cluster, viewer, micId } = await liveRoom("audio");
    const audio = await consume(viewer, cluster, "audio:consume", micId);
    delete audio.appData.transportId;

    expect(await resume(viewer, audio.id)).toEqual(notFound);
    expect(audio.paused).toBe(true);
  });

  it("still answers Room not found for a Room this box does not hold", async () => {
    const { viewer } = await liveRoom("audio");

    expect(await resume(viewer, randomUUID(), "9999999")).toEqual({
      success: false,
      error: Errors.ROOM_NOT_FOUND,
    });
  });
});

describe("consumer:resume refusal log", () => {
  const refusedLogs = (warn: ReturnType<typeof vi.spyOn>) =>
    warn.mock.calls.filter((c) => c[1] === "consumer:resume refused");

  it("logs a foreign consumer once as not_owned", async () => {
    const { cluster, viewer, micId } = await liveRoom("audio");
    const other = world.addSocket({ userId: OTHER_ID, rooms: [ROOM] });
    const theirs = await consume(other, cluster, "audio:consume", micId);
    const warn = vi.spyOn(logger, "warn");

    await resume(viewer, theirs.id);

    expect(refusedLogs(warn)).toEqual([
      [
        {
          roomId: ROOM,
          consumerId: theirs.id,
          userId: VIEWER_ID,
          socketId: viewer.socket.id,
          reason: "not_owned",
        },
        "consumer:resume refused",
      ],
    ]);
  });

  it("logs not_in_room when the socket left the Room", async () => {
    const { cluster, viewer, micId } = await liveRoom("audio");
    const audio = await consume(viewer, cluster, "audio:consume", micId);
    viewer.socket.rooms.delete(ROOM);
    const warn = vi.spyOn(logger, "warn");

    await resume(viewer, audio.id);

    const logs = refusedLogs(warn);
    expect(logs).toHaveLength(1);
    expect(logs[0]![0]).toMatchObject({ reason: "not_in_room" });
  });

  it("logs nothing for an accepted resume", async () => {
    const { cluster, viewer, micId } = await liveRoom("audio");
    const audio = await consume(viewer, cluster, "audio:consume", micId);
    const warn = vi.spyOn(logger, "warn");

    await resume(viewer, audio.id);

    expect(refusedLogs(warn)).toHaveLength(0);
  });
});
