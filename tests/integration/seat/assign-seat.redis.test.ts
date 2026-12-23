/**
 * The seat:assign script against a REAL Redis: whom it reports as displaced.
 *
 * Address: MSAB_TEST_REDIS_URL, else REDIS_HOST/REDIS_PORT db 15. Skipped LOUDLY
 * when no Redis answers. Each test uses its own room id and deletes only its own
 * keys; the db is never flushed.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { Redis } from "ioredis";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { SeatRepository } from "@src/domains/seat/seat.repository.js";

const url =
  process.env.MSAB_TEST_REDIS_URL ??
  `redis://${process.env.REDIS_HOST ?? "127.0.0.1"}:${process.env.REDIS_PORT ?? "6379"}/15`;

let redis: Redis | null = null;

beforeAll(async () => {
  const probe = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 1500 });
  try {
    await probe.connect();
    await probe.ping();
    redis = probe;
  } catch {
    probe.disconnect();
    console.warn(
      `\n⚠️  assign-seat.redis.test.ts SKIPPED — no Redis at ${url}. ` +
        `Set MSAB_TEST_REDIS_URL to run the seat:assign suite.\n`,
    );
  }
});

afterAll(async () => {
  await redis?.quit();
});

const SEATS = 15;
let roomCounter = 0;
const usedKeys: string[] = [];

function freshRoom(): string {
  const id = `test-assign-${Date.now()}-${++roomCounter}`;
  usedKeys.push(
    `room:${id}:seats`,
    `room:${id}:locked_seats`,
    ...["7", "8"].map((user) => `room:${id}:seat:user:${user}`),
  );
  return id;
}

afterEach(async () => {
  if (redis && usedKeys.length) await redis.del(...usedKeys);
  usedKeys.length = 0;
});

describe("seat:assign (real Redis)", () => {
  it("reports the user who sat there, seats the new one and frees the old one", async (ctx) => {
    if (!redis) return ctx.skip();
    const seats = new SeatRepository(redis);
    const room = freshRoom();
    await seats.takeSeat(room, "7", 3, SEATS);

    expect(await seats.assignSeat(room, "8", 3, SEATS)).toEqual({
      success: true,
      seatIndex: 3,
      displacedUserId: "7",
    });
    expect(await seats.readSeatHeld(room, "7")).toBe("none");
    expect(await seats.getSeatOccupant(room, 3)).toBe("8");
  });

  it("reports a user whose Seat was only reserved", async (ctx) => {
    if (!redis) return ctx.skip();
    const seats = new SeatRepository(redis);
    const room = freshRoom();
    await seats.takeSeat(room, "7", 3, SEATS);
    await seats.reserveSeat(room, "7", Date.now());

    expect(await seats.assignSeat(room, "8", 3, SEATS)).toMatchObject({ displacedUserId: "7" });
  });

  it("reports nobody for an empty Seat, a move, or the user's own Seat", async (ctx) => {
    if (!redis) return ctx.skip();
    const seats = new SeatRepository(redis);
    const room = freshRoom();

    expect(await seats.assignSeat(room, "8", 3, SEATS)).toEqual({ success: true, seatIndex: 3 });
    expect(await seats.assignSeat(room, "8", 3, SEATS)).toEqual({ success: true, seatIndex: 3 });
    expect(await seats.assignSeat(room, "8", 4, SEATS)).toEqual({
      success: true,
      seatIndex: 4,
      clearedSeatIndices: [3],
    });
  });
});
