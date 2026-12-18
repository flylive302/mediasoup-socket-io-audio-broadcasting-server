import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { closeAllUserProducers } from "@src/shared/producer-cleanup.js";
import { logger } from "@src/infrastructure/logger.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyMock = any;

const USER = 7;
const ROOM = "room-1";

function audioProducer(id: string, userId = USER) {
  return { id, closed: false, appData: { userId }, close: vi.fn() };
}

function client(producers: Record<string, string> = {}) {
  return {
    producers: new Map(Object.entries(producers)),
    isSpeaker: Object.keys(producers).length > 0,
  };
}

function room(
  producers: ReturnType<typeof audioProducer>[],
  closeVideoProducerOf?: (userId: number) => boolean,
) {
  const byId = new Map(producers.map((p) => [p.id, p]));
  return {
    getProducer: vi.fn((id: string) => byId.get(id) as AnyMock),
    ...(closeVideoProducerOf
      ? { closeVideoProducerOf: vi.fn(closeVideoProducerOf) }
      : {}),
  };
}

describe("closeAllUserProducers", () => {
  beforeEach(() => vi.clearAllMocks());

  it("closes the user's video producer even when they hold no audio producer", () => {
    const r = room([], () => true);
    const c = client();

    closeAllUserProducers(c, USER, ROOM, r, { reason: "kick" });

    expect(r.closeVideoProducerOf).toHaveBeenCalledExactlyOnceWith(USER);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "kick", roomId: ROOM, userId: USER }),
      expect.any(String),
    );
    expect(c.isSpeaker).toBe(false);
  });

  it("closes mic, music and video together", () => {
    const mic = audioProducer("mic-1");
    const music = audioProducer("music-1");
    const r = room([mic, music], () => true);
    const c = client({ mic: "mic-1", music: "music-1" });

    closeAllUserProducers(c, USER, ROOM, r);

    expect(r.closeVideoProducerOf).toHaveBeenCalledExactlyOnceWith(USER);
    expect(mic.close).toHaveBeenCalledOnce();
    expect(music.close).toHaveBeenCalledOnce();
    expect(c.producers.size).toBe(0);
    expect(c.isSpeaker).toBe(false);
  });

  it("logs no video line when the user had no video producer", () => {
    const r = room([], () => false);

    closeAllUserProducers(client(), USER, ROOM, r);

    expect(logger.info).not.toHaveBeenCalled();
  });

  it("works as before with a room that does not track video", () => {
    const mic = audioProducer("mic-1");
    const r = room([mic]);
    const c = client({ mic: "mic-1" });

    closeAllUserProducers(c, USER, ROOM, r);

    expect(mic.close).toHaveBeenCalledOnce();
    expect(c.producers.size).toBe(0);
    expect(c.isSpeaker).toBe(false);
  });

  it("is a no-op with no room and no producers", () => {
    const c = client();

    expect(() => closeAllUserProducers(c, USER, ROOM, undefined)).not.toThrow();
  });

  it("still skips an audio producer now owned by someone else", () => {
    const foreign = audioProducer("mic-1", 99);
    const r = room([foreign], () => false);
    const c = client({ mic: "mic-1" });

    closeAllUserProducers(c, USER, ROOM, r);

    expect(foreign.close).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ producerId: "mic-1", producerUserId: 99 }),
      expect.stringContaining("F-45"),
    );
    expect(c.producers.size).toBe(0);
  });
});
