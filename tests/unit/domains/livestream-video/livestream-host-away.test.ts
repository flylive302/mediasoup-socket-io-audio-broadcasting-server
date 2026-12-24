import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  LivestreamHostAway,
  EXPIRE_RETRY_MS,
  type HostMedia,
} from "@src/domains/livestream-video/livestream-host-away.js";
import { logger } from "@src/infrastructure/logger.js";

const WINDOW_MS = 120_000;
const NOW = 1_700_000_000_000;
const ROOM = "r1";

const LIVE: HostMedia = { sending: true, picture: "on" };
const CAMERA_OFF: HostMedia = { sending: true, picture: "off" };
const PAUSED: HostMedia = { sending: true, picture: "paused" };
const GONE: HostMedia = { sending: false, picture: "off" };

function setup() {
  const host: { media: HostMedia | null } = { media: GONE };
  const emit = vi.fn();
  const isOwner = vi.fn(async () => true);
  const isEdge = vi.fn(() => false);
  const isMovingAway = vi.fn(() => false);
  const saveStart = vi.fn(async () => {});
  const closeRoom = vi.fn(async (_roomId: string, _reason: string) => {});
  const away = new LivestreamHostAway(
    { emit, isOwner, isEdge, isMovingAway, closeRoom, saveStart, hostMedia: () => host.media },
    WINDOW_MS,
  );
  /** The Host's media changed; `event` is what the server then tells the module. */
  const becomes = (media: HostMedia, event: "lost" | "back") => {
    host.media = media;
    if (event === "lost") away.checkLost(ROOM);
    else away.checkBack(ROOM);
  };
  const goLive = () => {
    host.media = LIVE;
    away.pictureStarted(ROOM);
  };
  return { away, host, emit, isOwner, isEdge, isMovingAway, saveStart, closeRoom, becomes, goLive };
}

let h: ReturnType<typeof setup>;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const sent = () => h.emit.mock.calls.map((call) => call[1]);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.clearAllMocks();
  h = setup();
});
afterEach(() => {
  h.away.stopAll();
  vi.useRealTimers();
});

describe("when a live's Host goes away", () => {
  it("nothing sent any more: the Room hears it, with the end of the window", () => {
    h.away.open(ROOM, false);
    h.goLive();

    h.becomes(GONE, "lost");

    const window = { since: 1_700_000_000_000, endsAt: 1_700_000_120_000 };
    expect(h.emit).toHaveBeenCalledExactlyOnceWith(ROOM, "room:hostAway", { roomId: ROOM, ...window });
    expect(h.away.statusOf(ROOM)).toEqual({ hostLive: true, hostAway: window });
  });

  it("a paused picture counts as away while the sound goes on", () => {
    h.away.open(ROOM, false);
    h.goLive();

    h.becomes(PAUSED, "lost");

    expect(sent()).toEqual(["room:hostAway"]);
  });

  it("a Room still in the preview never goes away", async () => {
    h.away.open(ROOM, false);

    h.becomes(GONE, "lost");
    await pass(WINDOW_MS * 2);

    expect(h.emit).not.toHaveBeenCalled();
    expect(h.closeRoom).not.toHaveBeenCalled();
    expect(h.away.statusOf(ROOM)).toEqual({ hostLive: false, hostAway: null });
  });

  it.each([
    ["sound goes on without a picture (Camera off)", CAMERA_OFF],
    ["an old picture closes while the new one sends", LIVE],
  ])("not away: %s", (_name, media) => {
    h.away.open(ROOM, false);
    h.goLive();

    h.becomes(media, "lost");

    expect(h.emit).not.toHaveBeenCalled();
  });

  it("a second cause sends nothing and does not restart the window", async () => {
    h.away.open(ROOM, false);
    h.goLive();
    h.becomes(PAUSED, "lost");
    await pass(100_000);

    h.becomes(GONE, "lost");
    expect(sent()).toEqual(["room:hostAway"]);
    await pass(19_999);
    expect(h.closeRoom).not.toHaveBeenCalled();
    await pass(1);

    expect(h.closeRoom).toHaveBeenCalledExactlyOnceWith(ROOM, "host_away_timeout");
  });

  it("a Room this server does not know is ignored", () => {
    h.goLive();
    h.becomes(GONE, "lost");

    expect(h.emit).not.toHaveBeenCalled();
    expect(h.saveStart).not.toHaveBeenCalled();
    expect(h.away.statusOf(ROOM)).toEqual({ hostLive: false, hostAway: null });
  });
});

describe("when the Host comes back", () => {
  beforeEach(() => {
    h.away.open(ROOM, false);
    h.goLive();
  });

  it("a new picture ends it, and the live then outlasts the old window", async () => {
    h.becomes(GONE, "lost");

    h.goLive();
    await pass(WINDOW_MS * 2);

    expect(h.emit).toHaveBeenLastCalledWith(ROOM, "room:hostBack", { roomId: ROOM });
    expect(sent()).toEqual(["room:hostAway", "room:hostBack"]);
    expect(h.closeRoom).not.toHaveBeenCalled();
    expect(h.away.statusOf(ROOM)).toEqual({ hostLive: true, hostAway: null });
  });

  it("a resumed picture ends it; a repeated resume sends nothing", () => {
    h.becomes(PAUSED, "lost");

    h.becomes(LIVE, "back");
    h.becomes(LIVE, "back");

    expect(sent()).toEqual(["room:hostAway", "room:hostBack"]);
  });

  it("sound alone does not end it", async () => {
    h.becomes(GONE, "lost");

    h.becomes(CAMERA_OFF, "back");
    h.becomes(CAMERA_OFF, "lost");
    await pass(WINDOW_MS);

    expect(sent()).toEqual(["room:hostAway"]);
    expect(h.closeRoom).toHaveBeenCalledOnce();
  });

  it("the next absence gets a full window of its own", async () => {
    h.becomes(PAUSED, "lost");
    await pass(100_000);
    h.becomes(LIVE, "back");
    h.becomes(PAUSED, "lost");

    await pass(119_999);
    expect(h.closeRoom).not.toHaveBeenCalled();
    await pass(1);
    expect(h.closeRoom).toHaveBeenCalledOnce();
  });

  it("a new picture that is paused already does not end it", () => {
    h.becomes(GONE, "lost");

    h.host.media = PAUSED;
    h.away.pictureStarted(ROOM);

    expect(sent()).toEqual(["room:hostAway"]);
  });
});

describe("when the window ends", () => {
  beforeEach(() => {
    h.away.open(ROOM, false);
    h.goLive();
  });

  /** The ownership read hangs until the test answers it. */
  function slowOwnerRead() {
    let answer!: (owns: boolean) => void;
    h.isOwner.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    return (owns: boolean) => {
      answer(owns);
      return pass(0);
    };
  }

  it("does not close when the Host came back during the ownership read", async () => {
    const answer = slowOwnerRead();
    h.becomes(PAUSED, "lost");
    await pass(WINDOW_MS);
    h.becomes(LIVE, "back");

    await answer(true);

    expect(h.closeRoom).not.toHaveBeenCalled();
  });

  it("does not close for a newer absence, which keeps its own window", async () => {
    const answer = slowOwnerRead();
    h.becomes(PAUSED, "lost");
    await pass(WINDOW_MS);
    h.becomes(LIVE, "back");
    h.becomes(PAUSED, "lost");

    await answer(true);
    expect(h.closeRoom).not.toHaveBeenCalled();

    await pass(WINDOW_MS);
    expect(h.closeRoom).toHaveBeenCalledOnce();
  });

  it("does not close a Room that was closed and opened again during the ownership read", async () => {
    const answer = slowOwnerRead();
    h.becomes(GONE, "lost");
    await pass(WINDOW_MS);
    h.away.close(ROOM);
    h.away.open(ROOM, true);

    await answer(true);

    expect(h.closeRoom).not.toHaveBeenCalled();
  });

  it("never closes a Room another server owns", async () => {
    h.isOwner.mockResolvedValue(false);
    h.becomes(GONE, "lost");

    await pass(WINDOW_MS * 5);

    expect(h.isOwner).toHaveBeenCalled();
    expect(h.closeRoom).not.toHaveBeenCalled();
  });

  it("a claim that had only lapsed does not keep the live open for ever", async () => {
    h.isOwner.mockResolvedValueOnce(false);
    h.becomes(GONE, "lost");

    await pass(WINDOW_MS);
    expect(h.closeRoom).not.toHaveBeenCalled();
    await pass(WINDOW_MS);

    expect(h.closeRoom).toHaveBeenCalledExactlyOnceWith(ROOM, "host_away_timeout");
  });

  it("a failed ownership read keeps the Host away and is tried again soon", async () => {
    h.isOwner.mockRejectedValueOnce(new Error("redis down"));
    h.becomes(GONE, "lost");

    await pass(WINDOW_MS);
    expect(h.closeRoom).not.toHaveBeenCalled();
    expect(h.away.statusOf(ROOM).hostAway).not.toBeNull();
    await pass(EXPIRE_RETRY_MS);

    expect(h.closeRoom).toHaveBeenCalledOnce();
    expect(sent()).toEqual(["room:hostAway"]);
  });

  it("a Room on its way to another server is not closed, but looked at again soon", async () => {
    h.isMovingAway.mockReturnValue(true);
    h.becomes(GONE, "lost");

    await pass(WINDOW_MS + EXPIRE_RETRY_MS);
    expect(h.closeRoom).not.toHaveBeenCalled();
    h.isMovingAway.mockReturnValue(false);
    await pass(EXPIRE_RETRY_MS);

    expect(h.closeRoom).toHaveBeenCalledExactlyOnceWith(ROOM, "host_away_timeout");
  });

  it("a Host back between two tries is not cut", async () => {
    h.isOwner.mockRejectedValueOnce(new Error("redis down"));
    h.becomes(PAUSED, "lost");
    await pass(WINDOW_MS);

    h.becomes(LIVE, "back");
    await pass(WINDOW_MS);

    expect(h.closeRoom).not.toHaveBeenCalled();
  });
});

describe("a Room opened with a live that already started", () => {
  it("starts away with a full window", async () => {
    h.away.open(ROOM, true);

    expect(h.away.statusOf(ROOM)).toEqual({
      hostLive: true,
      hostAway: { since: 1_700_000_000_000, endsAt: 1_700_000_120_000 },
    });
    await pass(119_999);
    expect(h.closeRoom).not.toHaveBeenCalled();
    await pass(1);
    expect(h.closeRoom).toHaveBeenCalledExactlyOnceWith(ROOM, "host_away_timeout");
  });

  it("an edge Room does not", async () => {
    h.isEdge.mockReturnValue(true);

    h.away.open(ROOM, true);
    await pass(WINDOW_MS * 2);

    expect(h.emit).not.toHaveBeenCalled();
    expect(h.closeRoom).not.toHaveBeenCalled();
    expect(h.away.statusOf(ROOM).hostAway).toBeNull();
  });
});

describe("clearing", () => {
  it.each([
    ["close", () => h.away.close(ROOM)],
    ["stopAll", () => h.away.stopAll()],
  ])("%s drops the timer, and producers closing later start nothing", async (_name, clear) => {
    h.away.open(ROOM, false);
    h.goLive();
    h.becomes(PAUSED, "lost");

    clear();
    h.becomes(GONE, "lost");
    await pass(WINDOW_MS * 2);

    expect(sent()).toEqual(["room:hostAway"]);
    expect(h.closeRoom).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the start of the live", () => {
  it("is saved again with each new picture, so a lost write heals", async () => {
    h.away.open(ROOM, false);
    h.saveStart.mockRejectedValueOnce(new Error("redis down"));

    h.goLive();
    await pass(1_000);
    h.goLive();
    await pass(0);

    expect(h.saveStart.mock.calls).toEqual([
      [ROOM, 1_700_000_000_000],
      [ROOM, 1_700_000_001_000],
    ]);
    expect(h.away.statusOf(ROOM).hostLive).toBe(true);
  });
});

describe("nothing throws or rejects out of the module", () => {
  const boom = () => {
    throw new Error("boom");
  };
  const rejections: unknown[] = [];
  const onRejection = (err: unknown) => rejections.push(err);

  beforeEach(() => {
    rejections.length = 0;
    process.on("unhandledRejection", onRejection);
    vi.mocked(logger.warn).mockImplementation(boom);
    vi.mocked(logger.error).mockImplementation(boom);
  });
  afterEach(() => {
    process.off("unhandledRejection", onRejection);
    vi.mocked(logger.warn).mockReset();
    vi.mocked(logger.error).mockReset();
  });

  it("a throwing emit still leaves the timer running", async () => {
    h.emit.mockImplementation(boom);
    h.away.open(ROOM, false);

    expect(() => {
      h.goLive();
      h.becomes(GONE, "lost");
    }).not.toThrow();
    await pass(WINDOW_MS);

    expect(h.closeRoom).toHaveBeenCalledOnce();
  });

  it("a failing save, ownership read and close", async () => {
    h.saveStart.mockRejectedValue(new Error("redis down"));
    h.isOwner.mockRejectedValueOnce(new Error("redis down"));
    h.closeRoom.mockRejectedValue(new Error("redis down"));
    h.away.open(ROOM, false);
    h.goLive();
    h.becomes(GONE, "lost");

    await pass(WINDOW_MS + EXPIRE_RETRY_MS);
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(h.closeRoom).toHaveBeenCalledOnce();
    expect(rejections).toEqual([]);
  });
});
