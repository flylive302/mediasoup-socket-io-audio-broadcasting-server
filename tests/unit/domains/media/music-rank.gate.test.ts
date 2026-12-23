import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@src/infrastructure/metrics.js", () => ({
  metrics: { redisDegradations: { inc: vi.fn() } },
}));

import { refuseMusicWithoutRank } from "@src/domains/media/music-rank.gate.js";
import { logger } from "@src/infrastructure/logger.js";
import { Errors } from "@src/shared/errors.js";
import { __resetDedupe } from "@src/infrastructure/sentry/dedupe.js";

const ROOM = "room-1";
const USER = 42;

function setup(
  opts: {
    slotHolder?: string | null | Error;
    manager?: boolean | Error;
    kind?: "audio" | "livestream";
  } = {},
) {
  const { slotHolder = null, manager = false, kind = "audio" } = opts;
  const answer = <T>(value: T | Error) =>
    value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
  const context = {
    roomManager: { getRoom: () => ({ kind }) },
    redis: { get: vi.fn((_key: string) => answer(slotHolder)) },
    laravelClient: { canManageRoom: vi.fn(() => answer(manager)) },
  };
  const socket = { id: "socket-1", data: { user: { id: USER } } };
  const gate = (source: "mic" | "music" = "music") =>
    refuseMusicWithoutRank(ROOM, source, socket as never, context as never);
  return { gate, context };
}

const refusalLogs = () =>
  vi.mocked(logger.warn).mock.calls.filter(([, message]) => /^Music rejected/.test(String(message)));

beforeEach(() => {
  vi.clearAllMocks();
  __resetDedupe();
});

describe("refuseMusicWithoutRank", () => {
  it("refuses a user who may not manage the Room, with the error audioPlayer:play gives", async () => {
    const { gate, context } = setup({ manager: false });

    expect(await gate()).toEqual({ success: false, error: Errors.NOT_AUTHORIZED });
    expect(context.laravelClient.canManageRoom).toHaveBeenCalledExactlyOnceWith(ROOM, "42");
  });

  it("allows an owner or admin who holds no DJ slot yet: the app produces before it plays", async () => {
    expect(await setup({ manager: true, slotHolder: null }).gate()).toBeNull();
    expect(await setup({ manager: true, slotHolder: "7" }).gate()).toBeNull();
  });

  it("allows the DJ who holds the slot without asking Laravel", async () => {
    const { gate, context } = setup({ slotHolder: "42", manager: new Error("Laravel is down") });

    expect(await gate()).toBeNull();
    expect(context.redis.get).toHaveBeenCalledExactlyOnceWith("room:room-1:musicPlayer");
    expect(context.laravelClient.canManageRoom).not.toHaveBeenCalled();
  });

  it("asks for the rank when someone else holds the slot", async () => {
    expect(await setup({ slotHolder: "7" }).gate()).toEqual({
      success: false,
      error: Errors.NOT_AUTHORIZED,
    });
  });

  it("falls through to the rank when the slot cannot be read", async () => {
    const down = new Error("READONLY");
    expect(await setup({ slotHolder: down, manager: true }).gate()).toBeNull();
    expect(await setup({ slotHolder: down, manager: false }).gate()).toEqual({
      success: false,
      error: Errors.NOT_AUTHORIZED,
    });
  });

  it("answers AUTH_CHECK_FAILED when the rank check itself throws", async () => {
    expect(await setup({ manager: new Error("boom") }).gate()).toEqual({
      success: false,
      error: Errors.AUTH_CHECK_FAILED,
    });
  });

  it.each([
    ["a mic", "mic", "audio"],
    ["music in a Livestream Room", "music", "livestream"],
  ] as const)("does not look at %s", async (_name, source, kind) => {
    const { gate, context } = setup({ kind });

    expect(await gate(source)).toBeNull();
    expect(context.redis.get).not.toHaveBeenCalled();
    expect(context.laravelClient.canManageRoom).not.toHaveBeenCalled();
  });

  it("logs one refusal per socket, however often the client retries", async () => {
    const { gate } = setup();

    for (let i = 0; i < 5; i++) await gate();

    expect(refusalLogs()).toHaveLength(1);
  });
});
