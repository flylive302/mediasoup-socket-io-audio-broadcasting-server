import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Socket } from "socket.io";
import {
  closeRoomOps,
  ROOM_OP_HOLD_MS,
  runRoomOp,
  type RoomOp,
} from "@src/domains/room/room-op-queue.js";

const newSocket = () => ({}) as Socket;
const never = () => new Promise<never>(() => {});

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

describe("runRoomOp", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("runs the ops of one socket one after the other, in the order given", async () => {
    const socket = newSocket();
    const first = gate();
    const log: string[] = [];
    const a = runRoomOp(socket, async () => {
      log.push("a starts");
      await first.promise;
      log.push("a ends");
    });
    const b = runRoomOp(socket, async () => void log.push("b"));
    const c = runRoomOp(socket, async () => void log.push("c"));
    await vi.advanceTimersByTimeAsync(ROOM_OP_HOLD_MS - 1);
    expect(log).toEqual(["a starts"]);

    first.open();
    await Promise.all([a, b, c]);
    expect(log).toEqual(["a starts", "a ends", "b", "c"]);
  });

  it("never makes one socket wait for another", async () => {
    void runRoomOp(newSocket(), never);
    await expect(runRoomOp(newSocket(), async () => "done")).resolves.toBe("done");
  });

  it("passes a failure to its own caller only", async () => {
    const socket = newSocket();
    const a = runRoomOp(socket, async () => {
      throw new Error("boom");
    });
    const b = runRoomOp(socket, async () => "ok");
    await expect(a).rejects.toThrow("boom");
    await expect(b).resolves.toBe("ok");
  });

  it("gives up a hung op after the hold, and gives each op behind it its own full hold", async () => {
    const socket = newSocket();
    const seen: RoomOp[] = [];
    const second = gate();
    let thirdRan = false;
    void runRoomOp(socket, (op) => (seen.push(op), never()));
    void runRoomOp(socket, (op) => (seen.push(op), second.promise));
    void runRoomOp(socket, async () => void (thirdRan = true));

    await vi.advanceTimersByTimeAsync(ROOM_OP_HOLD_MS);
    expect(seen.map((op) => op.abandoned)).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(ROOM_OP_HOLD_MS - 1);
    expect(thirdRan).toBe(false);
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(thirdRan).toBe(true);
    expect(seen[1]!.abandoned).toBe(false);
  });

  it("counts the hold from the op's own start: one that already ran that long is given up at once", async () => {
    const socket = newSocket();
    let first!: RoomOp;
    void runRoomOp(socket, (op) => ((first = op), never()));
    await vi.advanceTimersByTimeAsync(ROOM_OP_HOLD_MS - 1_000);
    let secondRan = false;
    void runRoomOp(socket, () => ((secondRan = true), never()));
    await vi.advanceTimersByTimeAsync(999);
    expect(secondRan).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(secondRan).toBe(true);
    expect(first.abandoned).toBe(true);

    await vi.advanceTimersByTimeAsync(ROOM_OP_HOLD_MS * 2);
    let thirdRan = false;
    void runRoomOp(socket, async () => void (thirdRan = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(thirdRan).toBe(true);
  });

  it("does not give up a slow op with nothing behind it", async () => {
    let op!: RoomOp;
    void runRoomOp(newSocket(), (o) => ((op = o), never()));
    await vi.advanceTimersByTimeAsync(ROOM_OP_HOLD_MS * 10);
    expect(op.abandoned).toBe(false);
  });
});

describe("closeRoomOps", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("abandons the running and the waiting ops at once, and resolves when they are over", async () => {
    const socket = newSocket();
    const first = gate();
    const seen: RoomOp[] = [];
    let closed = false;
    void runRoomOp(socket, (op) => (seen.push(op), first.promise));
    void runRoomOp(socket, async (op) => void seen.push(op));
    const closing = closeRoomOps(socket).then(() => (closed = true));

    expect(seen[0]!.abandoned).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(closed).toBe(false);
    first.open();
    await closing;
    expect(seen.map((op) => op.abandoned)).toEqual([true, true]);
  });

  it("waits no longer than the hold for a hung op", async () => {
    const socket = newSocket();
    void runRoomOp(socket, never);
    let closed = false;
    void closeRoomOps(socket).then(() => (closed = true));
    await vi.advanceTimersByTimeAsync(ROOM_OP_HOLD_MS);
    expect(closed).toBe(true);
  });
});
