import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { ClientManager } from "@src/client/clientManager.js";
import {
  leaveOtherRooms,
  roomBeingJoined,
  runNewestJoin,
} from "@src/domains/room/leave-other-rooms.js";
import { closeRoomOps, type RoomOp } from "@src/domains/room/room-op-queue.js";
import type { AppContext } from "@src/context.js";

const A = "101";
const B = "202";
const C = "303";
const USER = 7;
const ME = "sock-me";

interface Setup {
  /** What `user:{id}:sockets` holds. */
  socketIds?: string[] | Error;
  /** What `user:{id}:room` holds. */
  record?: string | null;
  /** Sockets on this instance: id → the Room they are in. */
  local?: Record<string, string | null>;
  /** Sockets on other instances: id → every Socket.IO room they are in. */
  remote?: Record<string, string[]>;
  fleetDown?: boolean;
  seatFailsIn?: string;
}

function setup({ socketIds, record = B, local = {}, remote = {}, fleetDown, seatFailsIn }: Setup) {
  const clientManager = new ClientManager();
  const socket = (id: string, rooms: string[]) => ({
    id,
    data: { user: { id: USER } },
    rooms: new Set([id, ...rooms]),
    leave: vi.fn(),
  });
  const localSockets = new Map(
    Object.entries({ [ME]: B, ...local }).map(([id, roomId]) => {
      const s = socket(id, roomId ? [roomId] : []);
      clientManager.addClient(s as never);
      if (roomId) clientManager.setClientRoom(id, roomId);
      return [id, s] as const;
    }),
  );
  const remoteSockets = new Map(
    Object.entries(remote).map(([id, rooms]) => [
      id,
      socket(id, rooms),
    ]),
  );
  const sent: { to: string | string[]; event: string; payload: unknown }[] = [];
  const fetched: unknown[] = [];
  const io = {
    sockets: { sockets: localSockets },
    in: (target: string | string[]) => ({
      fetchSockets: async () => {
        fetched.push(target);
        if (fleetDown) throw new Error("timeout reached while waiting for fetchSockets response");
        return [target].flat().flatMap((id) => remoteSockets.get(id) ?? []);
      },
    }),
    to: (to: string | string[]) => ({
      emit: (event: string, payload: unknown) => void sent.push({ to, event, payload }),
    }),
  };
  const ids = socketIds ?? [ME, ...Object.keys(local), ...Object.keys(remote)];
  const getSocketIds = vi.fn(async () => {
    if (ids instanceof Error) throw ids;
    return ids;
  });
  const getUserRoom = vi.fn(async () => record);
  const clearUserRoom = vi.fn(async () => true);
  const leaveSeat = vi.fn(async (roomId: string) => {
    if (roomId === seatFailsIn) throw new Error("Command timed out");
    return { success: true, seatIndex: 2, clearedSeatIndices: [2] };
  });
  const adjustParticipantCount = vi.fn(async (_roomId: string, _delta: number) => 5);
  const transport = { closed: false, close: vi.fn() };
  const context = {
    io,
    clientManager,
    userSocketRepository: { getSocketIds },
    userRoomRepository: { getUserRoom, clearUserRoom },
    seatRepository: { leaveSeat },
    statusCoalescer: { submit: vi.fn() },
    roomManager: {
      state: { adjustParticipantCount },
      getRoom: () => ({ kind: "audio", getTransport: () => transport, getProducer: () => undefined }),
      livestreamHostOf: () => null,
    },
    redis: { eval: vi.fn(async () => ["denied", ""]), hdel: vi.fn(async () => 0) },
    cascadeRelay: null,
  } as unknown as AppContext;

  const me = localSockets.get(ME)!;
  return {
    me,
    run: () => leaveOtherRooms(me as never, B, context),
    localSockets,
    remoteSockets,
    clientManager,
    sent,
    fetched,
    getSocketIds,
    getUserRoom,
    leaveSeat,
    adjustParticipantCount,
    transport,
  };
}

const closedEvent = (roomId: string) => ({
  roomId,
  reason: "joined_another_room",
  timestamp: expect.any(Number),
});

function newOp(): RoomOp {
  const op = {
    socketGone: false,
    overtaken: false,
    get abandoned() {
      return op.overtaken;
    },
    overtake: () => void (op.overtaken = true),
  };
  return op;
}

describe("runNewestJoin", () => {
  const socketOf = (userId: number) => ({ data: { user: { id: userId } } }) as never;

  it("overtakes the user's running join of another Room, not one of the same Room or of another user", async () => {
    const ends = Promise.withResolvers<void>();
    const ops = { slow: newOp(), same: newOp(), stranger: newOp(), newest: newOp() };
    const running = [
      runNewestJoin(socketOf(USER), A, ops.slow, () => ends.promise),
      runNewestJoin(socketOf(USER + 1), A, ops.stranger, () => ends.promise),
      runNewestJoin(socketOf(USER), B, ops.same, () => ends.promise),
      runNewestJoin(socketOf(USER), B, ops.newest, () => ends.promise),
    ];

    expect(Object.entries(ops).filter(([, op]) => op.overtaken).map(([name]) => name)).toEqual(["slow"]);
    expect(roomBeingJoined(USER)).toBe(B);
    ends.resolve();
    await Promise.all(running);
    expect(roomBeingJoined(USER)).toBeNull();
    expect(roomBeingJoined(USER + 1)).toBeNull();
  });

  it("forgets a join that threw", async () => {
    const op = newOp();
    const join = runNewestJoin(socketOf(USER), A, op, async () => {
      throw new Error("boom");
    });
    await expect(join).rejects.toThrow("boom");
    expect(roomBeingJoined(USER)).toBeNull();
    await runNewestJoin(socketOf(USER), B, newOp(), async () => {});
    expect(op.overtaken).toBe(false);
  });
});

describe("leaveOtherRooms", () => {
  let joinOfC: Promise<void>;
  let letCEnd: () => void;
  beforeEach(() => {
    vi.clearAllMocks();
    joinOfC = new Promise<void>((resolve) => (letCEnd = resolve));
  });

  it("one socket: one Redis read and nothing else", async () => {
    const h = setup({});
    await h.run();

    expect(h.getSocketIds).toHaveBeenCalledTimes(1);
    expect(h.getUserRoom).not.toHaveBeenCalled();
    expect(h.fetched).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  it("another socket on this instance in A: out of A, told so, and no fleet-wide lookup", async () => {
    const h = setup({ local: { old: A } });
    h.clientManager.getClient("old")!.transports.set("t-1", "producer");
    await h.run();

    expect(h.localSockets.get("old")!.leave).toHaveBeenCalledWith(A);
    expect(h.clientManager.getClient("old")!.roomId).toBeUndefined();
    expect(h.transport.close).toHaveBeenCalledTimes(1);
    expect(h.adjustParticipantCount).toHaveBeenCalledWith(A, -1);
    expect(h.fetched).toEqual([]);
    expect(h.sent).toEqual([
      { to: A, event: "seat:cleared", payload: { seatIndex: 2, userId: USER } },
      { to: A, event: "room:userLeft", payload: { userId: USER } },
      { to: ["old"], event: "room:closed", payload: closedEvent(A) },
    ]);
    expect(h.clientManager.getClient(ME)!.roomId).toBe(B);
  });

  it("another socket on another instance: asks for that socket only, never for a Room's members", async () => {
    const h = setup({ remote: { far: [A, "dm:thread:9:user:7", "presence:user:5"] } });
    await h.run();

    expect(h.fetched).toEqual([["far"]]);
    // Its direct-message thread and its presence watch are not Rooms.
    expect(h.remoteSockets.get("far")!.leave.mock.calls).toEqual([[A]]);
    expect(h.adjustParticipantCount.mock.calls).toEqual([[A, -1]]);
    expect(h.sent.filter((s) => s.event === "room:closed")).toEqual([
      { to: ["far"], event: "room:closed", payload: closedEvent(A) },
    ]);
  });

  it("two sockets in A and one in C: each Room is left once", async () => {
    const h = setup({ local: { old: A, tab: C }, remote: { far: [A] } });
    await h.run();

    expect(h.leaveSeat.mock.calls.map((c) => c[0]).sort()).toEqual([A, C]);
    expect(h.adjustParticipantCount.mock.calls.sort()).toEqual([[A, -2], [C, -1]]);
    expect(h.sent.filter((s) => s.event === "room:userLeft").map((s) => s.to).sort()).toEqual([A, C]);
    expect(h.sent.filter((s) => s.event === "room:closed").map((s) => s.to)).toEqual(
      expect.arrayContaining([["old", "far"], ["tab"]]),
    );
  });

  it("the same Room on another socket is a reconnect: untouched", async () => {
    const h = setup({ local: { old: B }, remote: { far: [B] } });
    await h.run();

    expect(h.leaveSeat).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
  });

  it.each([
    ["a newer join went elsewhere", A],
    ["the user has left again", null],
    ["the record could not be read", null],
  ])("does nothing when %s", async (_why, record) => {
    const h = setup({ local: { old: A }, record });
    await h.run();

    expect(h.leaveSeat).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
    expect(h.clientManager.getClient("old")!.roomId).toBe(A);
  });

  it.each([
    ["the socket is gone", (h: ReturnType<typeof setup>) => void closeRoomOps(h.me as never)],
    [
      "the user is joining yet another Room",
      () => void runNewestJoin({ data: { user: { id: USER } } } as never, C, newOp(), async () => {
        await joinOfC;
      }),
    ],
  ])("stops before the eviction when %s", async (_why, happens) => {
    const h = setup({ local: { old: A } });
    happens(h);
    await h.run();
    expect(h.leaveSeat).not.toHaveBeenCalled();
    letCEnd();
    await joinOfC;
  });

  it("other instances do not answer: the sockets of this instance are still taken out", async () => {
    const h = setup({ local: { old: A }, remote: { far: [C] }, fleetDown: true });
    await h.run();

    expect(h.leaveSeat.mock.calls.map((c) => c[0])).toEqual([A]);
  });

  it("a failure in one Room does not keep the user in the other", async () => {
    const h = setup({ local: { old: A, tab: C }, seatFailsIn: A });
    await expect(h.run()).resolves.toBeUndefined();

    expect(h.sent.filter((s) => s.event === "room:closed").map((s) => s.to)).toEqual([["tab"]]);
  });
});
