import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  releaseRoomClaims,
  type ReleaseRoomClaimsDeps,
} from "@src/infrastructure/release-room-claims.js";

const never = <T>() => new Promise<T>(() => {});

function harness(overrides: Partial<ReleaseRoomClaimsDeps> = {}) {
  const logs: { level: "info" | "warn"; obj: Record<string, unknown> }[] = [];
  const log = (level: "info" | "warn") => (obj: unknown) => {
    logs.push({ level, obj: obj as Record<string, unknown> });
  };
  const releaseOwnership = vi.fn<ReleaseRoomClaimsDeps["releaseOwnership"]>(async () => ({
    rooms: 2,
    released: 1,
    failed: 0,
  }));
  const deps: ReleaseRoomClaimsDeps = {
    logger: { info: log("info"), warn: log("warn") } as ReleaseRoomClaimsDeps["logger"],
    whenBroadcastsIdle: async () => {},
    releaseOwnership,
    ...overrides,
  };
  return { deps, logs, releaseOwnership };
}

function start(deps: ReleaseRoomClaimsDeps) {
  const run = { returned: false, done: Promise.resolve() };
  run.done = releaseRoomClaims(deps).then(() => {
    run.returned = true;
  });
  return run;
}

const unhandled = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  unhandled.mockClear();
  process.on("unhandledRejection", unhandled);
});

afterEach(() => {
  vi.useRealTimers();
  process.off("unhandledRejection", unhandled);
});

describe("releaseRoomClaims", () => {
  it("releases this box's Rooms and logs the counts once", async () => {
    const { deps, logs, releaseOwnership } = harness();

    await releaseRoomClaims(deps);

    expect(releaseOwnership).toHaveBeenCalledOnce();
    expect(logs).toEqual([{ level: "info", obj: { rooms: 2, released: 1, failed: 0 } }]);
  });

  it("releases only after the running broadcast stop has finished", async () => {
    let endStop!: () => void;
    const { deps, releaseOwnership } = harness({
      whenBroadcastsIdle: () => new Promise((resolve) => (endStop = resolve)),
    });
    const run = start(deps);

    await vi.advanceTimersByTimeAsync(4_900);
    expect(releaseOwnership).not.toHaveBeenCalled();

    endStop();
    await run.done;
    expect(releaseOwnership).toHaveBeenCalledOnce();
  });

  it("still releases at the cap when a broadcast stop never ends", async () => {
    const { deps, logs, releaseOwnership } = harness({ whenBroadcastsIdle: never });
    const run = start(deps);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(releaseOwnership).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(releaseOwnership).toHaveBeenCalledOnce();
    expect(run.returned).toBe(true);
    expect(logs.map((l) => l.level)).toEqual(["warn", "info"]);
  });

  it("returns with a warning when Redis rejects", async () => {
    const { deps, logs } = harness({
      releaseOwnership: async () => {
        throw new Error("redis down");
      },
    });

    await expect(releaseRoomClaims(deps)).resolves.toBeUndefined();

    expect(logs.map((l) => l.level)).toEqual(["warn"]);
  });

  it("returns at the cap with a warning when Redis never answers", async () => {
    const { deps, logs } = harness({ releaseOwnership: never });
    const run = start(deps);

    await vi.advanceTimersByTimeAsync(2_999);
    expect(run.returned).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(run.returned).toBe(true);
    expect(logs.map((l) => l.level)).toEqual(["warn"]);
  });

  it("logs the counts at info when Redis refused some: the registry already warned", async () => {
    const { deps, logs } = harness({
      releaseOwnership: async () => ({ rooms: 2, released: 1, failed: 1 }),
    });

    await releaseRoomClaims(deps);

    expect(logs).toEqual([{ level: "info", obj: { rooms: 2, released: 1, failed: 1 } }]);
  });

  it("swallows a late failure of work it stopped waiting for", async () => {
    const failAfter = (ms: number) => () =>
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("late")), ms));
    const { deps } = harness({
      whenBroadcastsIdle: failAfter(20_000),
      releaseOwnership: failAfter(20_000),
    });
    const run = start(deps);

    await vi.advanceTimersByTimeAsync(8_000);
    expect(run.returned).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    vi.useRealTimers();
    await new Promise((resolve) => setImmediate(resolve));

    expect(unhandled).not.toHaveBeenCalled();
  });
});
