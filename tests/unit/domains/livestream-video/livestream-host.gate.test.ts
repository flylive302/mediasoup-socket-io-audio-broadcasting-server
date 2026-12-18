import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@src/domains/seat/seat.owner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@src/domains/seat/seat.owner.js")>()),
  fetchRoomOwner: vi.fn(),
}));

vi.mock("@src/domains/livestream-video/livestream-end.handler.js", () => ({
  livestreamEndHandler: () => () => {},
}));

import { config } from "@src/config/index.js";
import { livestreamVideoHandler } from "@src/domains/livestream-video/index.js";
import {
  rememberGoLiveAllowed,
  refuseUnlessGoLiveAllowed,
  refuseUnlessHost,
  refuseUnlessOwner,
} from "@src/domains/livestream-video/livestream-host.gate.js";
import { fetchRoomOwner } from "@src/domains/seat/seat.owner.js";
import { LARAVEL_LOOKUP_TIMEOUT_MS } from "@src/integrations/laravel/room-facts.js";
import { logger } from "@src/infrastructure/logger.js";
import { Errors } from "@src/shared/errors.js";

const ROOM = "1234567";
const HOST = "42";

const fetchOwner = vi.mocked(fetchRoomOwner);

function context() {
  const getGoLiveVerdict = vi.fn();
  const getUserSeat = vi.fn();
  const ctx = {
    laravelClient: { getGoLiveVerdict },
    seatRepository: { getUserSeat },
  } as unknown as AppContext;
  return { ctx, getGoLiveVerdict, getUserSeat };
}

// A fresh object per call: the memo is keyed by socket identity.
function socket(userId = Number(HOST)): Socket {
  return { id: `s-${Math.random()}`, data: { user: { id: userId } } } as unknown as Socket;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("refuseUnlessOwner", () => {
  it("passes the Room owner", async () => {
    const { ctx } = context();
    fetchOwner.mockResolvedValue(HOST);

    expect(await refuseUnlessOwner(ROOM, HOST, ctx)).toBeNull();
    expect(fetchOwner).toHaveBeenCalledWith(ROOM, ctx);
  });

  it("refuses anyone else with not_host", async () => {
    const { ctx } = context();
    fetchOwner.mockResolvedValue("99");

    expect(await refuseUnlessOwner(ROOM, HOST, ctx)).toEqual({
      success: false,
      error: Errors.NOT_HOST,
    });
  });

  it("fails closed with AUTH_CHECK_FAILED and a warning when the lookup throws", async () => {
    const { ctx } = context();
    fetchOwner.mockRejectedValue(new Error("Authorization timeout"));

    expect(await refuseUnlessOwner(ROOM, HOST, ctx)).toEqual({
      success: false,
      error: Errors.AUTH_CHECK_FAILED,
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe("refuseUnlessHost", () => {
  it("passes the owner on Seat 0", async () => {
    const { ctx, getUserSeat } = context();
    fetchOwner.mockResolvedValue(HOST);
    getUserSeat.mockResolvedValue(0);

    expect(await refuseUnlessHost(ROOM, HOST, ctx)).toBeNull();
    expect(getUserSeat).toHaveBeenCalledWith(ROOM, HOST);
  });

  it.each([
    ["another Seat", 2],
    ["no Seat (or a Redis error)", null],
  ])("refuses the owner on %s with not_host", async (_n, seat) => {
    const { ctx, getUserSeat } = context();
    fetchOwner.mockResolvedValue(HOST);
    getUserSeat.mockResolvedValue(seat);

    expect(await refuseUnlessHost(ROOM, HOST, ctx)).toEqual({
      success: false,
      error: Errors.NOT_HOST,
    });
  });

  it("refuses a non-owner without reading the seat", async () => {
    const { ctx, getUserSeat } = context();
    fetchOwner.mockResolvedValue("99");

    expect(await refuseUnlessHost(ROOM, HOST, ctx)).toEqual({
      success: false,
      error: Errors.NOT_HOST,
    });
    expect(getUserSeat).not.toHaveBeenCalled();
  });

  it("passes the owner-lookup failure through", async () => {
    const { ctx, getUserSeat } = context();
    fetchOwner.mockRejectedValue(new Error("down"));

    expect(await refuseUnlessHost(ROOM, HOST, ctx)).toEqual({
      success: false,
      error: Errors.AUTH_CHECK_FAILED,
    });
    expect(getUserSeat).not.toHaveBeenCalled();
  });
});

describe("refuseUnlessGoLiveAllowed", () => {
  it("asks Laravel with the lookup timeout and passes an allowed verdict", async () => {
    const { ctx, getGoLiveVerdict } = context();
    getGoLiveVerdict.mockResolvedValue({ allowed: true, code: null });

    expect(await refuseUnlessGoLiveAllowed(ROOM, socket(), ctx)).toBeNull();
    expect(getGoLiveVerdict).toHaveBeenCalledWith(ROOM, HOST, LARAVEL_LOOKUP_TIMEOUT_MS);
  });

  it("a remembered (socket, Room) is not asked again", async () => {
    const { ctx, getGoLiveVerdict } = context();
    const s = socket();
    rememberGoLiveAllowed(s, ROOM);

    expect(await refuseUnlessGoLiveAllowed(ROOM, s, ctx)).toBeNull();
    expect(getGoLiveVerdict).not.toHaveBeenCalled();
  });

  it("the gate itself remembers nothing: an allowed verdict is asked again until the handler remembers it", async () => {
    const { ctx, getGoLiveVerdict } = context();
    getGoLiveVerdict.mockResolvedValue({ allowed: true, code: null });
    const s = socket();

    await refuseUnlessGoLiveAllowed(ROOM, s, ctx);
    await refuseUnlessGoLiveAllowed(ROOM, s, ctx);

    expect(getGoLiveVerdict).toHaveBeenCalledTimes(2);
  });

  it("asks again for another socket", async () => {
    const { ctx, getGoLiveVerdict } = context();
    getGoLiveVerdict.mockResolvedValue({ allowed: true, code: null });
    rememberGoLiveAllowed(socket(), ROOM);

    await refuseUnlessGoLiveAllowed(ROOM, socket(), ctx);

    expect(getGoLiveVerdict).toHaveBeenCalledTimes(1);
  });

  it("asks again for another Room on the same socket", async () => {
    const { ctx, getGoLiveVerdict } = context();
    getGoLiveVerdict.mockResolvedValue({ allowed: true, code: null });
    const s = socket();
    rememberGoLiveAllowed(s, ROOM);

    await refuseUnlessGoLiveAllowed("7654321", s, ctx);

    expect(getGoLiveVerdict).toHaveBeenCalledTimes(1);
    expect(getGoLiveVerdict).toHaveBeenLastCalledWith("7654321", HOST, LARAVEL_LOOKUP_TIMEOUT_MS);
  });

  it("passes a refusal's code through", async () => {
    const { ctx, getGoLiveVerdict } = context();
    getGoLiveVerdict
      .mockResolvedValueOnce({ allowed: false, code: "some_future_code" })
      .mockResolvedValueOnce({ allowed: true, code: null });
    const s = socket();

    expect(await refuseUnlessGoLiveAllowed(ROOM, s, ctx)).toEqual({
      success: false,
      error: "some_future_code",
    });
    expect(await refuseUnlessGoLiveAllowed(ROOM, s, ctx)).toBeNull();
    expect(getGoLiveVerdict).toHaveBeenCalledTimes(2);
  });

  it("refuses a throw with go_live_check_failed and logs its message", async () => {
    const { ctx, getGoLiveVerdict } = context();
    getGoLiveVerdict
      .mockRejectedValueOnce(new Error("Go Live lookup failed: status 404"))
      .mockResolvedValueOnce({ allowed: true, code: null });
    const s = socket();

    expect(await refuseUnlessGoLiveAllowed(ROOM, s, ctx)).toEqual({
      success: false,
      error: Errors.GO_LIVE_CHECK_FAILED,
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ errorMessage: "Go Live lookup failed: status 404" }),
      expect.any(String),
    );
    expect(await refuseUnlessGoLiveAllowed(ROOM, s, ctx)).toBeNull();
    expect(getGoLiveVerdict).toHaveBeenCalledTimes(2);
  });
});

describe("video:produce gate order", () => {
  type Flag = { LIVESTREAM_VIDEO_ENABLED: boolean };
  const original = config.LIVESTREAM_VIDEO_ENABLED;

  afterEach(() => {
    (config as unknown as Flag).LIVESTREAM_VIDEO_ENABLED = original;
  });

  it("never asks the Go Live lookup for a non-owner", async () => {
    (config as unknown as Flag).LIVESTREAM_VIDEO_ENABLED = true;
    const { ctx, getGoLiveVerdict, getUserSeat } = context();
    const transportId = randomUUID();
    const cluster = {
      kind: "livestream",
      getTransport: (id: string) =>
        id === transportId ? { closed: false, appData: { isProducer: true } } : undefined,
    };
    Object.assign(ctx, {
      roomManager: { getRoom: (id: string) => (id === ROOM ? cluster : undefined) },
      cascadeCoordinator: null,
    });
    fetchOwner.mockResolvedValue("99");
    getUserSeat.mockResolvedValue(0);
    const listeners = new Map<string, (payload: unknown, ack: (r: unknown) => void) => unknown>();
    const s = {
      id: "s-1",
      data: { user: { id: Number(HOST) } },
      rooms: new Set([ROOM]),
      on: (event: string, fn: (payload: unknown, ack: (r: unknown) => void) => unknown) =>
        listeners.set(event, fn),
    } as unknown as Socket;
    livestreamVideoHandler(s, ctx);

    const ack = await new Promise((resolve) => {
      void listeners.get("video:produce")!(
        { roomId: ROOM, transportId, kind: "video", rtpParameters: { codecs: [] } },
        resolve,
      );
    });

    expect(ack).toEqual({ success: false, error: Errors.NOT_HOST });
    expect(getGoLiveVerdict).not.toHaveBeenCalled();
  });
});
