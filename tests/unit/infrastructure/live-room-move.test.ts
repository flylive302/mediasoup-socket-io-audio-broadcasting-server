import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { LiveRoomMover, LIVE_ROOM_MOVE_TIMINGS } from "@src/infrastructure/live-room-move.js";
import type { RepinRoomAnswer } from "@src/integrations/types.js";

const T = LIVE_ROOM_MOVE_TIMINGS;
/** Long enough for any number of capped steps of one Room. */
const LONG = 60_000;

type Step = (roomId: string) => Promise<unknown>;

/** A box with live Rooms. `log` holds what the move did to each, in order. */
function box(roomIds: string[]) {
  const held = new Set(roomIds);
  const marked = new Set<string>();
  const muted = new Set<string>();
  const log: string[] = [];
  const answers = new Map<string, Array<RepinRoomAnswer | Promise<RepinRoomAnswer>>>();
  const warn = vi.fn();
  /** Replace a step of one test: it runs after the step is logged. */
  const on: Record<string, Step> = {};
  const step = (name: string) => async (roomId: string) => {
    log.push(`${name} ${roomId}`);
    await on[name]?.(roomId);
  };

  const makeSocket = (roomId: string, closes: "at once" | "when forced" = "at once") => {
    const listeners: Array<() => void> = [];
    const socket = {
      connected: true,
      once: (_event: "disconnect", listener: () => void) => listeners.push(listener),
      conn: {
        close: (discard?: boolean) => {
          log.push(`${discard ? "force-close" : "close"} ${roomId}`);
          if (!socket.connected || (closes === "when forced" && !discard)) return;
          socket.connected = false;
          for (const listener of listeners) listener();
        },
      },
    };
    return socket;
  };
  const sockets = new Map(roomIds.map((id) => [id, [makeSocket(id)]]));

  const laravel = {
    repinRoom: vi.fn(async (roomId: string, _timeoutMs: number): Promise<RepinRoomAnswer> => {
      log.push(`repin ${roomId}`);
      return (await answers.get(roomId)?.shift()) ?? "moved";
    }),
    assertRoomPin: vi.fn(async (roomId: string) => {
      log.push(`pin ${roomId}`);
      return true;
    }),
    whenPinsSettled: vi.fn(async (roomId: string) => {
      await on["pins"]?.(roomId);
    }),
  };

  const b = { failedReleases: 0, present: 0, owner: null as string | null };
  /** Rooms this box reported as ended. */
  const ended: string[] = [];
  const mover = new LiveRoomMover({
    logger: { info: vi.fn(), warn, error: vi.fn() },
    laravel,
    rooms: {
      listRoomIds: () => [...held],
      isCascaded: (id) => id.startsWith("cascaded"),
      livestreamHostOf: (id) => (id.startsWith("live") && held.has(id) ? "7" : null),
      markMovingAway: (id) => {
        log.push(`mark ${id}`);
        marked.add(id);
      },
      unmarkMovingAway: (id) => {
        if (marked.delete(id)) log.push(`unmark ${id}`);
      },
      evictLocalRoom: async (id) => {
        held.delete(id);
        await step("evict")(id);
      },
      releaseRoomClaim: async (id) => {
        await step("release")(id);
        const failed = b.failedReleases-- > 0 ? 1 : 0;
        return { rooms: 1, released: 1 - failed, failed };
      },
    },
    status: {
      mute: (id) => {
        log.push(`mute ${id}`);
        muted.add(id);
      },
      unmute: (id) => {
        muted.delete(id);
      },
      whenSent: step("status sent"),
      postEnded: async (id) => {
        ended.push(id);
      },
    },
    socketsInRoom: (id) => sockets.get(id) ?? [],
    whenDisconnectsReach: (stage, id) => step(stage)(id),
    whenBroadcastIdle: step("hls idle"),
    countPresent: async (id) => {
      await step("count")(id);
      return b.present;
    },
    ownerOf: async (id) => {
      await step("owner")(id);
      return b.owner;
    },
  });

  return Object.assign(b, {
    mover,
    laravel,
    log,
    held,
    marked,
    muted,
    answers,
    on,
    sockets,
    makeSocket,
    warn,
    ended,
  });
}

const never = () => new Promise<never>(() => {});
const warnedSteps = (warn: ReturnType<typeof vi.fn>) =>
  warn.mock.calls.flatMap(([ctx]) => (ctx?.step ? [`${ctx.step} ${ctx.roomId}`] : []));

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("LiveRoomMover — one Room", () => {
  it("marks, re-pins, mutes, closes, waits, evicts, then gives up the claim", async () => {
    const b = box(["1"]);
    const totals = b.mover.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(b.log).toEqual([
      "mark 1",
      "repin 1",
      "mute 1",
      "close 1",
      "status sent 1",
      "left 1",
      "evict 1",
      "hls idle 1",
      "release 1",
    ]);
    expect(totals).toEqual({ moved: 1, kept: 0, supported: true });
    expect([...b.marked]).toEqual(["1"]);
    expect([...b.muted]).toEqual(["1"]);
    expect(b.mover.busy).toBe(false);
    expect(b.warn).not.toHaveBeenCalled();
  });

  it("holds the claim until the disconnect handlers are done", async () => {
    const b = box(["1"]);
    let finish!: () => void;
    b.on["left"] = () => new Promise<void>((resolve) => (finish = resolve));
    b.mover.start();
    await vi.advanceTimersByTimeAsync(T.handOverMs - 1);
    expect(b.log).not.toContain("evict 1");
    expect(b.mover.busy).toBe(true);

    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(b.log.slice(-3)).toEqual(["evict 1", "hls idle 1", "release 1"]);
  });

  it("drops the unsent data of a socket that will not close, and spares the others the wait", async () => {
    const b = box(["1"]);
    b.sockets.set("1", [b.makeSocket("1"), b.makeSocket("1", "when forced")]);
    b.mover.start();
    await vi.advanceTimersByTimeAsync(T.forceCloseMs);
    expect(b.log).toContain("force-close 1");
    expect(b.log).toContain("release 1");
    expect(b.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["left", "disconnect handlers"],
    ["status sent", "status post"],
    ["evict", "local eviction"],
    ["hls idle", "HLS publisher"],
    ["release", "claim release"],
  ])("goes on when this never ends: %s", async (hanging, warned) => {
    const b = box(["1"]);
    b.on[hanging] = never;
    const totals = b.mover.start();
    await vi.advanceTimersByTimeAsync(LONG);
    expect(b.log).toContain("release 1");
    expect(warnedSteps(b.warn)).toEqual([`${warned} 1`]);
    expect(totals.moved).toBe(1);
    expect(b.mover.busy).toBe(false);
  });

  it.each(["left", "status sent", "evict", "hls idle", "release"])(
    "goes on when this fails: %s",
    async (failing) => {
      const b = box(["1"]);
      b.on[failing] = async () => {
        throw new Error("boom");
      };
      b.mover.start();
      await vi.advanceTimersByTimeAsync(LONG);
      expect(b.log).toContain("release 1");
      expect(b.mover.busy).toBe(false);
    },
  );
});

describe("LiveRoomMover — the time between the cut and the claim release", () => {
  const hangs = ["left", "status sent", "evict", "hls idle"];

  it("is one deadline for all steps, and each step still starts", async () => {
    const b = box(["1"]);
    for (const step of hangs) b.on[step] = never;
    b.mover.start();
    await vi.advanceTimersByTimeAsync(2_499);
    expect(b.log).not.toContain("evict 1");

    await vi.advanceTimersByTimeAsync(20);
    expect(b.log.slice(-3)).toEqual(["evict 1", "hls idle 1", "release 1"]);
    expect(b.mover.busy).toBe(false);
  });

  it("gives a later step what the earlier ones left", async () => {
    const b = box(["1"]);
    b.on["left"] = () => new Promise((resolve) => setTimeout(resolve, 2_000));
    b.on["evict"] = never;
    b.mover.start();
    await vi.advanceTimersByTimeAsync(2_499);
    expect(b.log).toContain("evict 1");
    expect(b.log).not.toContain("release 1");
    await vi.advanceTimersByTimeAsync(20);
    expect(b.log).toContain("release 1");
  });
});

describe("LiveRoomMover — a claim Redis would not delete", () => {
  const releases = (log: string[]) => log.filter((l) => l === "release 1").length;

  it("is tried once more", async () => {
    const b = box(["1"]);
    b.failedReleases = 1;
    b.mover.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(releases(b.log)).toBe(2);
    expect(b.warn).not.toHaveBeenCalled();
  });

  it("is tried once more when the first try hangs", async () => {
    const b = box(["1"]);
    let tries = 0;
    b.on["release"] = () => (++tries === 1 ? never() : Promise.resolve());
    b.mover.start();
    await vi.advanceTimersByTimeAsync(LONG);
    expect(releases(b.log)).toBe(2);
    expect(b.warn).not.toHaveBeenCalled();
    expect(b.mover.busy).toBe(false);
  });

  it("is reported with its Room after two tries", async () => {
    const b = box(["1"]);
    b.failedReleases = Infinity;
    b.mover.start();
    await vi.advanceTimersByTimeAsync(LONG);
    expect(releases(b.log)).toBe(2);
    expect(warnedSteps(b.warn)).toEqual(["claim release 1"]);
  });
});

describe("LiveRoomMover — what Laravel answers", () => {
  const touched = (log: string[]) => log.filter((l) => /^(close|mute|evict|release)/.test(l));

  it("kept: unmarks the Room, leaves its users alone and does not ask again soon", async () => {
    const b = box(["1"]);
    b.answers.set("1", ["kept"]);
    const totals = b.mover.start();
    await vi.advanceTimersByTimeAsync(T.keptRetryMs - 1);
    expect(b.log).toEqual(["mark 1", "repin 1", "unmark 1"]);
    expect(totals).toEqual({ moved: 0, kept: 1, supported: true });
  });

  it("older Laravel: moves no live Room for the rest of the drain", async () => {
    const b = box(["1", "2", "3", "4", "5", "6", "7", "8"]);
    for (const id of b.held) b.answers.set(id, ["unsupported"]);
    const totals = b.mover.start();
    await vi.advanceTimersByTimeAsync(LONG);
    expect(b.laravel.repinRoom).toHaveBeenCalledTimes(T.concurrency);
    expect(touched(b.log)).toEqual([]);
    expect(b.marked.size).toBe(0);
    expect(totals.supported).toBe(false);
    expect(b.laravel.assertRoomPin).not.toHaveBeenCalled();
  });

  it("one failure: asks once more, then moves", async () => {
    const b = box(["1"]);
    b.answers.set("1", ["failed", "moved"]);
    const totals = b.mover.start();
    await vi.advanceTimersByTimeAsync(LONG);
    expect(b.laravel.repinRoom).toHaveBeenCalledTimes(2);
    expect(totals.moved).toBe(1);
    expect(b.laravel.assertRoomPin).not.toHaveBeenCalled();
  });

  it.each(["failed", "kept", "unsupported"] as const)(
    "a failure, then %s: keeps the Room and takes its pin back",
    async (second) => {
      const b = box(["1"]);
      b.answers.set("1", ["failed", second]);
      b.mover.start();
      await vi.advanceTimersByTimeAsync(T.keptRetryMs);
      expect(b.log).toEqual(["mark 1", "repin 1", "repin 1", "unmark 1", "pin 1"]);
    },
  );

  it("an answer that never comes counts as a failure", async () => {
    const b = box(["1"]);
    b.laravel.repinRoom.mockImplementation(never);
    const totals = b.mover.start();
    await vi.advanceTimersByTimeAsync(2 * T.repinTimeoutMs + T.repinRetryDelayMs);
    expect(b.laravel.repinRoom).toHaveBeenCalledTimes(2);
    expect(totals.kept).toBe(1);
    expect(b.laravel.assertRoomPin).toHaveBeenCalledOnce();
    expect(b.mover.busy).toBe(false);
  });

  it("waits for an earlier pin-room before the re-pin, and never re-pins over one", async () => {
    const b = box(["1"]);
    let land!: () => void;
    b.on["pins"] = () => new Promise<void>((resolve) => (land = resolve));
    b.mover.start();
    await vi.advanceTimersByTimeAsync(T.stepCapMs);
    expect(b.laravel.repinRoom).not.toHaveBeenCalled();
    expect(warnedSteps(b.warn)).toEqual(["earlier pin-room 1"]);
    expect(b.log.slice(0, 2)).toEqual(["mark 1", "unmark 1"]);

    await vi.advanceTimersByTimeAsync(T.rescanMs);
    land();
    await vi.advanceTimersByTimeAsync(0);
    expect(b.log).toContain("release 1");
  });
});

describe("LiveRoomMover — a Room that stayed is tried again in the same drain", () => {
  const asksOf = (b: ReturnType<typeof box>, id: string) =>
    b.laravel.repinRoom.mock.calls.filter(([asked]) => asked === id).length;

  it("10 s later, and the totals then count it as moved only", async () => {
    const b = box(["1"]);
    b.answers.set("1", ["kept", "kept"]);
    const totals = b.mover.start();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(asksOf(b, "1")).toBe(1);
    expect(totals).toEqual({ moved: 0, kept: 1, supported: true });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(asksOf(b, "1")).toBe(2);
    expect(totals).toEqual({ moved: 0, kept: 1, supported: true });

    await vi.advanceTimersByTimeAsync(11_000);
    expect(b.log.at(-1)).toBe("release 1");
    expect(totals).toEqual({ moved: 1, kept: 0, supported: true });
    expect(JSON.parse(JSON.stringify(totals))).toEqual({ moved: 1, kept: 0, supported: true });
  });

  it("counts as kept until the later try succeeds", async () => {
    const b = box(["1"]);
    let answer!: (a: RepinRoomAnswer) => void;
    b.answers.set("1", ["kept", new Promise((resolve) => (answer = resolve))]);
    const totals = b.mover.start();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(asksOf(b, "1")).toBe(2);
    expect(totals.kept).toBe(1);
    answer("moved");
    await vi.advanceTimersByTimeAsync(0);
    expect(totals).toEqual({ moved: 1, kept: 0, supported: true });
  });

  it("not after another Room showed that Laravel is too old", async () => {
    const b = box(["1", "2"]);
    b.answers.set("1", ["kept"]);
    b.answers.set("2", ["unsupported"]);
    const totals = b.mover.start();
    await vi.advanceTimersByTimeAsync(LONG);
    expect(b.laravel.repinRoom).toHaveBeenCalledTimes(2);
    expect(totals).toEqual({ moved: 0, kept: 2, supported: false });
  });

  it.each(["stop", "cancel"] as const)("not after %s", async (end) => {
    const b = box(["1"]);
    b.answers.set("1", ["kept"]);
    b.mover.start();
    await vi.advanceTimersByTimeAsync(1_000);
    b.mover[end]();
    await vi.advanceTimersByTimeAsync(LONG);
    expect(asksOf(b, "1")).toBe(1);
  });

  it("leaves the count at once when it closes by itself", async () => {
    const b = box(["1", "2"]);
    b.answers.set("1", ["kept"]);
    b.answers.set("2", ["kept"]);
    const totals = b.mover.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(totals.kept).toBe(2);
    b.held.delete("1");
    expect(totals.kept).toBe(1);
  });

  it("a Room opened again under the same id is new: it does not wait", async () => {
    const b = box(["1"]);
    b.answers.set("1", ["kept"]);
    const totals = b.mover.start();
    await vi.advanceTimersByTimeAsync(1_000);
    b.held.delete("1");
    await vi.advanceTimersByTimeAsync(T.rescanMs);
    b.held.add("1");
    await vi.advanceTimersByTimeAsync(T.rescanMs);
    expect(totals).toEqual({ moved: 1, kept: 0, supported: true });
  });

  it("never holds up a Room that was not tried yet", async () => {
    // Every answer hangs, so one try of a Room takes longer than the wait for the next.
    const ids = Array.from({ length: 3 * T.concurrency }, (_, i) => String(i));
    const b = box(ids);
    b.laravel.repinRoom.mockImplementation(never);
    b.mover.start();
    await vi.advanceTimersByTimeAsync(3 * (2 * T.repinTimeoutMs + T.repinRetryDelayMs));
    expect(new Set(b.laravel.repinRoom.mock.calls.map(([id]) => id)).size).toBe(ids.length);
  });

  it("counts a Room whose earlier pin-room hangs, and tries it again soon", async () => {
    const b = box(["1"]);
    let hanging = true;
    b.on["pins"] = () => (hanging ? never() : Promise.resolve());
    const totals = b.mover.start();
    await vi.advanceTimersByTimeAsync(T.stepCapMs);
    expect(totals.kept).toBe(1);
    hanging = false;
    await vi.advanceTimersByTimeAsync(T.stepCapMs + 2 * T.rescanMs);
    expect(totals).toEqual({ moved: 1, kept: 0, supported: true });
  });
});

describe("LiveRoomMover — the loop", () => {
  it("moves a few Rooms at a time, and Rooms that appear later", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => String(i));
    const b = box(ids);
    let running = 0;
    let most = 0;
    b.on["left"] = async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 300));
      running--;
    };
    const totals = b.mover.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(totals.moved).toBe(10);
    expect(most).toBe(T.concurrency);

    b.held.add("late");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(totals.moved).toBe(11);
  });

  it("leaves cascaded Rooms alone", async () => {
    const b = box(["cascaded-1"]);
    b.mover.start();
    await vi.advanceTimersByTimeAsync(LONG);
    expect(b.log).toEqual([]);
  });

  it("starts no move after stop, but finishes the one that runs and keeps its mark", async () => {
    const b = box(["1"]);
    let answer!: (a: RepinRoomAnswer) => void;
    b.answers.set("1", [new Promise((resolve) => (answer = resolve))]);
    b.mover.start();
    await vi.advanceTimersByTimeAsync(0);
    b.mover.stop();
    b.held.add("2");
    answer("moved");
    await vi.advanceTimersByTimeAsync(LONG);
    expect(b.log).toContain("release 1");
    expect(b.log.join()).not.toContain("2");
    expect([...b.marked]).toEqual(["1"]);
  });
});

describe("LiveRoomMover — cancelled in the middle", () => {
  it("before the answer: unmarks at once, then takes the pin back and cuts nobody", async () => {
    const b = box(["1"]);
    let answer!: (a: RepinRoomAnswer) => void;
    b.answers.set("1", [new Promise((resolve) => (answer = resolve))]);
    b.mover.start();
    await vi.advanceTimersByTimeAsync(0);

    b.mover.cancel();
    expect(b.marked.size).toBe(0);
    answer("moved");
    await vi.advanceTimersByTimeAsync(LONG);

    expect(b.log).toEqual(["mark 1", "repin 1", "unmark 1", "pin 1"]);
    expect(b.muted.size).toBe(0);
  });

  it("after a failure: does not ask again, but takes the pin back", async () => {
    const b = box(["1"]);
    b.answers.set("1", ["failed", "moved"]);
    b.mover.start();
    await vi.advanceTimersByTimeAsync(0);
    b.mover.cancel();
    await vi.advanceTimersByTimeAsync(LONG);
    expect(b.laravel.repinRoom).toHaveBeenCalledOnce();
    expect(b.laravel.assertRoomPin).toHaveBeenCalledOnce();
  });

  it("after the re-pin: finishes the move, and only then forgets the Room", async () => {
    const b = box(["1"]);
    let finish!: () => void;
    b.on["left"] = () => new Promise<void>((resolve) => (finish = resolve));
    b.mover.start();
    await vi.advanceTimersByTimeAsync(0);

    b.mover.cancel();
    expect([...b.marked]).toEqual(["1"]);
    expect([...b.muted]).toEqual(["1"]);
    finish();
    await vi.advanceTimersByTimeAsync(LONG);

    expect(b.log.slice(-3)).toEqual(["release 1", "done 1", "unmark 1"]);
    expect(b.muted.size).toBe(0);
    expect(b.laravel.assertRoomPin).not.toHaveBeenCalled();
  });

  it("Rooms that already left are forgotten once their last counts are done", async () => {
    const b = box(["1"]);
    let finish!: () => void;
    b.on["done"] = () => new Promise<void>((resolve) => (finish = resolve));
    b.mover.start();
    await vi.advanceTimersByTimeAsync(0);
    b.mover.cancel();
    await vi.advanceTimersByTimeAsync(0);
    expect([...b.muted]).toEqual(["1"]);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(b.muted.size).toBe(0);
    expect(b.marked.size).toBe(0);
  });

  it("starts nothing new, and a next drain waits for the move still running", async () => {
    const b = box(["1", "2", "3", "4", "5", "6"]);
    let answer!: (a: RepinRoomAnswer) => void;
    b.answers.set("1", [new Promise((resolve) => (answer = resolve))]);
    for (const id of ["2", "3", "4", "5", "6"]) b.answers.set(id, ["kept"]);
    b.mover.start();
    await vi.advanceTimersByTimeAsync(0);
    b.mover.cancel();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(b.laravel.repinRoom).toHaveBeenCalledTimes(T.concurrency);

    const asksOf1 = () => b.laravel.repinRoom.mock.calls.filter(([id]) => id === "1").length;
    b.mover.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asksOf1()).toBe(1);
    answer("moved");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asksOf1()).toBe(2);
    expect(b.log.indexOf("pin 1")).toBeLessThan(b.log.lastIndexOf("repin 1"));
  });
});

describe("LiveRoomMover — a moved Room nobody came back to", () => {
  const CHECK_MS = 8_000;

  it("is reported as ended once, 8 s after the claim release", async () => {
    const b = box(["1"]);
    b.mover.start();
    await vi.advanceTimersByTimeAsync(CHECK_MS - 1);
    expect(b.ended).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(b.ended).toEqual(["1"]);
    await vi.advanceTimersByTimeAsync(LONG);
    expect(b.ended).toEqual(["1"]);
    expect([...b.muted]).toEqual(["1"]);
  });

  it("reads the owner last, when nobody is there", async () => {
    const b = box(["1"]);
    b.mover.start();
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    expect(b.log.slice(-2)).toEqual(["count 1", "owner 1"]);
  });

  it("never holds the drain open", async () => {
    const b = box(["1"]);
    b.on["count"] = never;
    b.mover.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(b.log).toContain("release 1");
    expect(b.mover.busy).toBe(false);
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    expect(b.log).toContain("count 1");
    expect(b.mover.busy).toBe(false);
  });

  it("is still reported when the drain ended meanwhile", async () => {
    const b = box(["1"]);
    b.mover.start();
    await vi.advanceTimersByTimeAsync(1_000);
    b.mover.stop();
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    expect(b.ended).toEqual(["1"]);
  });

  type World = ReturnType<typeof box>;
  const boom = async () => {
    throw new Error("boom");
  };
  it.each<[string, (b: World) => void]>([
    ["another box owns it", (b) => (b.owner = "i-2")],
    ["somebody is in it", (b) => (b.present = 1)],
    ["the presence read fails", (b) => (b.on["count"] = boom)],
    ["the presence read hangs", (b) => (b.on["count"] = never)],
    ["the owner read fails", (b) => (b.on["owner"] = boom)],
    ["the owner read hangs", (b) => (b.on["owner"] = never)],
    ["the claim release failed", (b) => (b.failedReleases = Infinity)],
  ])("is left alone when %s", async (_case, arrange) => {
    const b = box(["1"]);
    arrange(b);
    b.mover.start();
    await vi.advanceTimersByTimeAsync(LONG);
    expect(b.log).toContain("release 1");
    expect(b.ended).toEqual([]);
  });

  it("is left alone when it is a Livestream Room", async () => {
    const b = box(["live-1"]);
    b.mover.start();
    await vi.advanceTimersByTimeAsync(LONG);
    expect(b.log).toContain("release live-1");
    expect(b.ended).toEqual([]);
  });

  it("is left alone when the drain was cancelled before the check", async () => {
    const b = box(["1"]);
    b.mover.start();
    await vi.advanceTimersByTimeAsync(1_000);
    b.mover.cancel();
    await vi.advanceTimersByTimeAsync(LONG);
    expect(b.ended).toEqual([]);
  });

  it("is left alone when the drain is cancelled during the last read", async () => {
    const b = box(["1"]);
    let answer!: () => void;
    b.on["owner"] = () => new Promise<void>((resolve) => (answer = resolve));
    b.mover.start();
    await vi.advanceTimersByTimeAsync(CHECK_MS);
    b.mover.cancel();
    answer();
    await vi.advanceTimersByTimeAsync(LONG);
    expect(b.ended).toEqual([]);
  });
});
