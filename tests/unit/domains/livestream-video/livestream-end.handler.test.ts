import { beforeEach, describe, expect, it, vi } from "vitest";

const flags = vi.hoisted(() => ({ LIVESTREAM_VIDEO_ENABLED: true }));

// `src/config` validates env via Zod at module load and `process.env` is empty in CI.
vi.mock("@src/config/index.js", () => ({ config: flags }));
vi.mock("@src/config/mediasoup.js", () => ({
  mediasoupConfig: { router: { mediaCodecs: [] }, maxIncomingBitrate: 0 },
}));
vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@src/infrastructure/metrics.js", () => ({
  metrics: {
    eventsTotal: { inc: vi.fn() },
    eventLatency: { observe: vi.fn() },
    seatRoomGateRejections: { inc: vi.fn() },
  },
}));

import { livestreamEndHandler } from "@src/domains/livestream-video/livestream-end.handler.js";
import { clearRoomOwner } from "@src/domains/seat/seat.owner.js";
import { Errors } from "@src/shared/errors.js";

const ROOM = "room-1";
const HOST_ID = 42;

function makeContext(opts: { kind?: "audio" | "livestream" | null; ownerId?: number; ownerFails?: boolean } = {}) {
  const kind = opts.kind === undefined ? "livestream" : opts.kind;
  const getRoomData = opts.ownerFails
    ? vi.fn().mockRejectedValue(new Error("laravel down"))
    : vi.fn().mockResolvedValue({ owner_id: opts.ownerId ?? HOST_ID, kind: kind ?? "audio", max_seats: null });
  return {
    roomManager: {
      getRoom: vi.fn(() => (kind ? { kind, supportsVideo: kind === "livestream" } : undefined)),
      closeRoom: vi.fn().mockResolvedValue(undefined),
    },
    laravelClient: { getRoomData },
    cascadeCoordinator: null,
  };
}

function makeSocket(rooms: string[] = [ROOM]) {
  return { data: { user: { id: HOST_ID } }, rooms: new Set(rooms), nsp: {} };
}

async function end(context: ReturnType<typeof makeContext>, payload: unknown = { roomId: ROOM }, socket = makeSocket()) {
  const ack = vi.fn();
  await livestreamEndHandler(socket as never, context as never)(payload, ack);
  return ack;
}

describe("livestream:end", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRoomOwner(ROOM);
    flags.LIVESTREAM_VIDEO_ENABLED = true;
  });

  it("the Host in a Livestream Room closes it once with reason livestream_ended", async () => {
    const context = makeContext();

    const ack = await end(context);

    expect(ack).toHaveBeenCalledExactlyOnceWith({ success: true });
    expect(context.roomManager.closeRoom).toHaveBeenCalledExactlyOnceWith(ROOM, "livestream_ended");
  });

  it("still ends when the flag was flipped off mid-live", async () => {
    flags.LIVESTREAM_VIDEO_ENABLED = false;
    const context = makeContext();

    const ack = await end(context);

    expect(ack).toHaveBeenCalledExactlyOnceWith({ success: true });
    expect(context.roomManager.closeRoom).toHaveBeenCalledExactlyOnceWith(ROOM, "livestream_ended");
  });

  it("refuses an Audio Room with not_livestream_room", async () => {
    const context = makeContext({ kind: "audio" });

    const ack = await end(context);

    expect(ack).toHaveBeenCalledExactlyOnceWith({ success: false, error: Errors.NOT_LIVESTREAM_ROOM });
    expect(context.roomManager.closeRoom).not.toHaveBeenCalled();
  });

  it("refuses a non-owner with not_host", async () => {
    const context = makeContext({ ownerId: 7 });

    const ack = await end(context);

    expect(ack).toHaveBeenCalledExactlyOnceWith({ success: false, error: Errors.NOT_HOST });
    expect(context.roomManager.closeRoom).not.toHaveBeenCalled();
  });

  it("fails closed when the owner lookup throws", async () => {
    const context = makeContext({ ownerFails: true });

    const ack = await end(context);

    expect(ack).toHaveBeenCalledExactlyOnceWith({ success: false, error: Errors.AUTH_CHECK_FAILED });
    expect(context.roomManager.closeRoom).not.toHaveBeenCalled();
  });

  it("refuses a socket that is not in the Room", async () => {
    const context = makeContext();

    const ack = await end(context, { roomId: ROOM }, makeSocket([]));

    expect(ack).toHaveBeenCalledExactlyOnceWith({ success: false, error: Errors.NOT_IN_ROOM });
    expect(context.roomManager.closeRoom).not.toHaveBeenCalled();
    expect(context.laravelClient.getRoomData).not.toHaveBeenCalled();
  });

  it("rejects a payload without roomId", async () => {
    const context = makeContext();

    const ack = await end(context, {});

    expect(ack).toHaveBeenCalledExactlyOnceWith({ success: false, error: Errors.INVALID_PAYLOAD });
    expect(context.roomManager.closeRoom).not.toHaveBeenCalled();
  });
});
