import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const config = vi.hoisted(() => ({
  LIVESTREAM_HLS_ENABLED: true,
  LIVESTREAM_HLS_LOCK_RECHECK_MS: 30_000,
}));
vi.mock("@src/config/index.js", () => ({ config }));
vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  LockWriter,
  lockChangeSchema,
  type LockChange,
} from "@src/domains/livestream-video/hls/stored-lock.js";

const ROOM = "7";
const PERIOD_MS = 30_000;
const lock = (versionMs: number | null = 100): LockChange => ({ roomId: ROOM, isPrivate: true, versionMs });
const unlock = (versionMs: number | null = 200): LockChange => ({ roomId: ROOM, isPrivate: false, versionMs });

function setup() {
  const redis = { down: true, hasNewer: false };
  const store = vi.fn(async (_change: LockChange, _isRetry: boolean) => {
    if (redis.down) throw new Error("redis down");
    return !redis.hasNewer;
  });
  const onStoredLate = vi.fn();
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const writer = new LockWriter({ store, onStoredLate, logger: logger as never });
  return { redis, store, onStoredLate, logger, writer };
}

beforeEach(() => {
  vi.useFakeTimers();
  config.LIVESTREAM_HLS_ENABLED = true;
});
afterEach(() => vi.useRealTimers());

describe("a lock or unlock is stored", () => {
  it("at once: one write, no timer, nothing told late", async () => {
    const { redis, store, onStoredLate, writer } = setup();
    redis.down = false;

    expect(await writer.write(lock())).toBe("stored");

    expect(store.mock.calls).toEqual([[lock(), false]]);
    expect(vi.getTimerCount()).toBe(0);
    expect(onStoredLate).not.toHaveBeenCalled();
  });

  it("not at all when a newer one is stored", async () => {
    const { redis, writer } = setup();
    Object.assign(redis, { down: false, hasNewer: true });

    expect(await writer.write(unlock())).toBe("outdated");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["lock", lock()],
    ["unlock", unlock()],
  ])("a failed %s is tried again until it is stored, and told once then", async (_name, change) => {
    const { redis, store, onStoredLate, writer } = setup();

    expect(await writer.write(change)).toBe("failed");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onStoredLate).not.toHaveBeenCalled();
    redis.down = false;
    await vi.advanceTimersByTimeAsync(PERIOD_MS);

    expect(onStoredLate.mock.calls).toEqual([[change]]);
    expect(store.mock.calls.at(-1)).toEqual([change, true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("however long Redis was down, the next try comes within one period", async () => {
    const { redis, store, writer } = setup();
    await writer.write(lock());
    await vi.advanceTimersByTimeAsync(300_000);
    redis.down = false;
    store.mockClear();
    await vi.advanceTimersByTimeAsync(PERIOD_MS);

    expect(store).toHaveBeenCalledTimes(1);
  });

  it("a newer lock ends the retries of an unlock, whether or not it could be stored", async () => {
    const { redis, store, onStoredLate, writer } = setup();
    await writer.write(unlock(200));
    await writer.write(lock(300));
    store.mockClear();
    redis.down = false;
    await vi.advanceTimersByTimeAsync(PERIOD_MS * 2);

    expect(store.mock.calls).toEqual([[lock(300), true]]);
    expect(onStoredLate.mock.calls).toEqual([[lock(300)]]);
  });

  it("an unlock that failed is dropped when another box has stored a newer lock", async () => {
    const { redis, onStoredLate, writer } = setup();
    await writer.write(unlock());
    Object.assign(redis, { down: false, hasNewer: true });
    await vi.advanceTimersByTimeAsync(PERIOD_MS * 2);

    expect(onStoredLate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up after ten minutes, loudly", async () => {
    const { store, logger, writer } = setup();
    await writer.write(unlock());
    await vi.advanceTimersByTimeAsync(600_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(logger.error).toHaveBeenCalledTimes(1);

    store.mockClear();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(store).not.toHaveBeenCalled();
  });

  it("tier off: a failed write is not tried again", async () => {
    config.LIVESTREAM_HLS_ENABLED = false;
    const { store, writer } = setup();

    expect(await writer.write(lock())).toBe("failed");
    expect(vi.getTimerCount()).toBe(0);
    expect(store).toHaveBeenCalledTimes(1);
  });
});

describe("the message between boxes", () => {
  it("a box on the release before sends no time: that is no proof, not a bad message", () => {
    expect(lockChangeSchema.parse({ roomId: ROOM, isPrivate: true })).toEqual(lock(null));
    expect(lockChangeSchema.parse(lock(100))).toEqual(lock(100));
  });
});
