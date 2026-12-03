import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@src/infrastructure/metrics.js", () => ({
  metrics: {
    eventsTotal: { inc: vi.fn() },
    eventLatency: { observe: vi.fn() },
  },
}));

import { createHandler } from "@src/shared/handler.utils.js";
import { Errors } from "@src/shared/errors.js";

// A client controls every emit argument: `socket.emit("x", payload, "x")` hands
// the listener a string where the ack function would be.
const schema = z.object({ roomId: z.string() });
const socket = { data: { user: { id: 42 } } };
const context = {};

describe("createHandler with a non-function ack argument", () => {
  const inner = vi.fn().mockResolvedValue({ success: true });

  beforeEach(() => vi.clearAllMocks());

  function listener() {
    return createHandler("test:event", schema, inner)(socket as never, context as never) as (
      payload: unknown,
      callback: unknown,
    ) => Promise<void>;
  }

  it("invalid payload: the listener promise resolves", async () => {
    await expect(listener()({ roomId: 1 }, "x")).resolves.toBeUndefined();

    expect(inner).not.toHaveBeenCalled();
  });

  it("valid payload: the handler runs and the listener promise resolves", async () => {
    const settled = listener()({ roomId: "room-1" }, "x");
    await settled.catch(() => undefined);

    expect(inner).toHaveBeenCalledOnce();
    await expect(settled).resolves.toBeUndefined();
  });

  it("handler throws: a function ack receives INTERNAL_ERROR and the listener promise resolves", async () => {
    inner.mockRejectedValueOnce(new Error("boom"));
    const ack = vi.fn();

    await expect(listener()({ roomId: "room-1" }, ack)).resolves.toBeUndefined();

    expect(ack).toHaveBeenCalledOnce();
    expect(ack).toHaveBeenCalledWith({ success: false, error: Errors.INTERNAL_ERROR });
  });

  it("handler throws with a non-function ack: the listener promise resolves", async () => {
    inner.mockRejectedValueOnce(new Error("boom"));

    await expect(listener()({ roomId: "room-1" }, "x")).resolves.toBeUndefined();

    expect(inner).toHaveBeenCalledOnce();
  });

  it("invalid payload: a function ack receives INVALID_PAYLOAD", async () => {
    const ack = vi.fn();

    await listener()({ roomId: 1 }, ack);

    expect(ack).toHaveBeenCalledOnce();
    expect(ack).toHaveBeenCalledWith({ success: false, error: Errors.INVALID_PAYLOAD });
  });

  it("valid payload: a function ack receives the handler's result", async () => {
    inner.mockResolvedValueOnce({ success: true, data: { seat: 3 } });
    const ack = vi.fn();

    await listener()({ roomId: "room-1" }, ack);

    expect(ack).toHaveBeenCalledOnce();
    expect(ack).toHaveBeenCalledWith({ success: true, data: { seat: 3 } });
  });
});
