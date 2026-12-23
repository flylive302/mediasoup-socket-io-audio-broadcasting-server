import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { clientsOfUserInRoom, closeUserMic } from "@src/domains/media/close-user-mic.js";
import { logger } from "@src/infrastructure/logger.js";

const ROOM = "room-1";
const USER = 7;

function audioProducer(id: string, userId: unknown = USER) {
  return { id, closed: false, appData: { userId }, close: vi.fn() };
}

function clientOf(userId: number, producers: Record<string, string>) {
  return { userId, producers: new Map(Object.entries(producers)), isSpeaker: true };
}

function setup(
  clients: ReturnType<typeof clientOf>[],
  producers: ReturnType<typeof audioProducer>[],
  room: { kind: string } | null = { kind: "audio" },
  untracked: ReturnType<typeof audioProducer>[] = [],
) {
  const byId = new Map(producers.map((p) => [p.id, p]));
  const emit = vi.fn();
  const context = {
    io: { to: vi.fn(() => ({ emit })) },
    clientManager: { getClientsInRoom: vi.fn(() => clients) },
    roomManager: {
      getRoom: () =>
        room
          ? { ...room, getProducer: (id: string) => byId.get(id), openMicsOf: () => untracked }
          : undefined,
    },
    broadcastController: { onSpeakerChange: vi.fn() },
    cascadeCoordinator: null as unknown,
    cascadeRelay: null,
  };
  const close = () => closeUserMic(ROOM, USER, "test", context as never);
  return { close, emit, context };
}

beforeEach(() => vi.clearAllMocks());

describe("closeUserMic", () => {
  it("closes the mic on each of the user's clients, tells the Room, and re-mixes once", () => {
    const mics = [audioProducer("mic-a"), audioProducer("mic-b")];
    const music = audioProducer("music-a");
    const a = clientOf(USER, { mic: "mic-a", music: "music-a" });
    const b = clientOf(USER, { mic: "mic-b" });
    const { close, emit, context } = setup([a, b], [...mics, music]);

    close();

    for (const mic of mics) expect(mic.close).toHaveBeenCalledOnce();
    expect(music.close).not.toHaveBeenCalled();
    expect([...a.producers.keys()]).toEqual(["music"]);
    expect([a.isSpeaker, b.isSpeaker]).toEqual([true, false]);
    expect(context.io.to).toHaveBeenCalledWith(ROOM);
    expect(emit.mock.calls).toEqual([
      ["audio:producerClosed", { producerId: "mic-a", userId: USER }],
      ["audio:producerClosed", { producerId: "mic-b", userId: USER }],
    ]);
    expect(context.broadcastController.onSpeakerChange).toHaveBeenCalledExactlyOnceWith(ROOM);
  });

  it("tears down the reverse pipe on an edge, and survives a failing teardown", async () => {
    const { close, context, emit } = setup(
      [clientOf(USER, { mic: "mic-a" })],
      [audioProducer("mic-a")],
    );
    const closeReversePipe = vi.fn().mockRejectedValue(new Error("origin gone"));
    context.cascadeCoordinator = { isEdgeRoom: () => true, closeReversePipe };

    expect(close).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));

    expect(closeReversePipe).toHaveBeenCalledExactlyOnceWith(ROOM, "mic-a");
    expect(emit).toHaveBeenCalledOnce();
  });

  it("opens no reverse-pipe teardown on the origin", () => {
    const { close, context } = setup([clientOf(USER, { mic: "mic-a" })], [audioProducer("mic-a")]);
    const closeReversePipe = vi.fn();
    context.cascadeCoordinator = { isEdgeRoom: () => false, closeReversePipe };

    close();

    expect(closeReversePipe).not.toHaveBeenCalled();
  });

  it("skips a producer that now belongs to someone else, and announces nothing", () => {
    const foreign = audioProducer("mic-a", 99);
    const { close, emit, context } = setup([clientOf(USER, { mic: "mic-a" })], [foreign]);

    close();

    expect(foreign.close).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(context.broadcastController.onSpeakerChange).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ producerUserId: 99 }),
      expect.stringContaining("F-45"),
    );
  });

  it("closes and announces an open mic no client tracks any more", () => {
    const lost = audioProducer("mic-lost");
    const { close, emit } = setup([clientOf(USER, {})], [lost], { kind: "audio" }, [lost]);

    close();

    expect(lost.close).toHaveBeenCalledOnce();
    expect(emit.mock.calls).toEqual([
      ["audio:producerClosed", { producerId: "mic-lost", userId: USER }],
    ]);
  });

  it("announces nothing for a mic that was already closed", () => {
    const mic = { ...audioProducer("mic-a"), closed: true };
    const client = clientOf(USER, { mic: "mic-a" });
    const { close, emit } = setup([client], [mic]);

    close();

    expect(emit).not.toHaveBeenCalled();
    expect(client.producers.size).toBe(0);
  });

  it("keeps tracking a mic the Room does not know yet, so the next close reaches it", () => {
    const client = clientOf(USER, { mic: "mic-a" });
    const { close, emit } = setup([client], []);

    close();

    expect(client.producers.get("mic")).toBe("mic-a");
    expect(emit).not.toHaveBeenCalled();
  });

  it.each([
    ["a Livestream Room", { kind: "livestream" }],
    ["a Room this instance does not host", null],
  ])("does nothing in %s", (_name, room) => {
    const mic = audioProducer("mic-a");
    const { close, emit } = setup([clientOf(USER, { mic: "mic-a" })], [mic], room);

    close();

    expect(mic.close).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });
});

describe("clientsOfUserInRoom", () => {
  it("matches a Redis string id against the numeric ids clients hold", () => {
    const mine = [clientOf(USER, {}), clientOf(USER, {})];
    const clientManager = { getClientsInRoom: () => [mine[0], clientOf(77, {}), mine[1]] };

    expect(clientsOfUserInRoom(clientManager as never, ROOM, "7")).toEqual(mine);
    expect(clientsOfUserInRoom(clientManager as never, ROOM, 7)).toEqual(mine);
  });
});
