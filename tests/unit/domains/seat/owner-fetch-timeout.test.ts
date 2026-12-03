import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { clearRoomOwner, verifyRoomOwner } from "@src/domains/seat/seat.owner.js";
import { Errors } from "@src/shared/errors.js";

const ROOM = "room-1";
const REAL_OWNER_ID = "7";

function makeHangingLaravelContext() {
  return {
    laravelClient: {
      getRoomData: vi.fn(() => new Promise<never>(() => {})),
    },
  };
}

describe("owner-only actions when Laravel does not answer", () => {
  beforeEach(() => {
    clearRoomOwner(ROOM);
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    clearRoomOwner(ROOM);
  });

  it("refuses the real owner once the owner lookup times out (fail closed)", async () => {
    const context = makeHangingLaravelContext();
    const settled = vi.fn();

    const pending = verifyRoomOwner(ROOM, REAL_OWNER_ID, context as never);
    pending.then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).not.toHaveBeenCalled();

    await vi.advanceTimersToNextTimerAsync();

    expect(await pending).toEqual({
      allowed: false,
      error: Errors.AUTH_CHECK_FAILED,
    });
    expect(context.laravelClient.getRoomData).toHaveBeenCalledWith(ROOM);
  });
});
