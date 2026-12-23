import { describe, it, expect, vi, beforeEach } from "vitest";

const mockDropLuckyNumberPick = vi.fn().mockResolvedValue(undefined);
vi.mock("@src/domains/lucky-number/index.js", () => ({
  dropLuckyNumberPick: (...args: unknown[]) => mockDropLuckyNumberPick(...args),
}));

import { finalizeLeave } from "@src/domains/room/leave-finalizer.js";
import { reactOnProducerClose } from "@src/domains/media/media.handler.js";
import { PresenceTracker } from "@src/domains/room/presence-tracker.js";
import type { Server } from "socket.io";
import type { RoomStateRepository } from "@src/domains/room/roomState.js";
import type { AppContext } from "@src/context.js";

const ROOM = "room-1";
const LEAVER = "sock-leaver";
const LEAVER_ID = 100;

/**
 * Membership-backed harness. `members` is the set of socket ids the Redis
 * adapter reports for ROOM. This is the load-bearing detail the advisor flagged:
 * by the time `disconnect` fires, Socket.IO has ALREADY removed the socket from
 * its rooms, so the disconnect path must pre-remove the leaver; the explicit
 * path removes it via `socket.leave()`. Both must end at the same membership →
 * the same presence count → identical backend updates.
 */
interface HarnessOpts {
  // realtime-22: seat indices the user holds (reserveSeat's return). Empty (the
  // default) models a non-seated leaver → today's plain-leave path.
  reservedIndices?: number[];
  // realtime-22: when set, the room is (or isn't) a cascade edge for the gate.
  isEdgeRoom?: boolean;
  // realtime-22: the leaveSeat result for the immediate-release path.
  leaveResult?: { success: boolean; seatIndex?: number; clearedSeatIndices?: number[] };
  // msab-crash-drain 02: model the Redis adapter rejecting the cross-instance
  // fetchSockets fan-out (an absent fleet peer mid-roll).
  fetchSocketsRejects?: boolean;
  // room-47 stale-socket fix: other socket ids this user holds in ROOM on this
  // instance, each with its live/dead state as the namespace reports it.
  siblingSockets?: Array<{ id: string; connected: boolean }>;
  /** Another box may own ROOM by now. */
  claimReleased?: () => boolean;
  /** The Room this socket is in by the time the leave runs. Default: ROOM. */
  clientRoomId?: string;
}

function harness(members: Set<string>, opts: HarnessOpts = {}) {
  const io = {
    in: () => ({
      fetchSockets: async () => {
        if (opts.fetchSocketsRejects) {
          throw new Error("timeout reached while waiting for fetchSockets response");
        }
        return [...members].map((id) => ({
          id,
          data: { user: { id: id === "sock-new-box" ? LEAVER_ID : 1 } },
        }));
      },
      // msab-load-stability 01: presence now goes through fetchSocketsSafe,
      // which degrades to the adapter-free `.local` view on cross-node failure.
      local: {
        fetchSockets: async () => [...members].map((id) => ({ id })),
      },
    }),
  } as unknown as Server;

  const state = {
    reconcileParticipantCount: vi.fn(async (_r: string, count: number) => count),
  } as unknown as RoomStateRepository;

  const presenceTracker = new PresenceTracker(io, state);

  const submit = vi.fn();
  const recordActivity = vi.fn(async () => {});
  const clearUserRoom = vi.fn(async () => {});
  const client: { roomId?: string; transports: Map<string, string> } = {
    roomId: opts.clientRoomId ?? ROOM,
    transports: new Map(),
  };
  const clearClientRoom = vi.fn(() => {
    delete client.roomId;
  });
  const emit = vi.fn();
  const leaveSeat = vi.fn(async () => opts.leaveResult ?? { success: false });
  const reserveSeat = vi.fn(async () => opts.reservedIndices ?? []);
  const reclaimSeat = vi.fn(async () => ({ reclaimed: true }));

  const context = {
    io,
    roomManager: { getRoom: () => undefined, isClaimReleased: () => opts.claimReleased?.() ?? false },
    clientManager: {
      getClient: () => client,
      clearClientRoom,
      getSocketIdsByUserInRoom: () => [
        LEAVER,
        ...(opts.siblingSockets ?? []).map((s) => s.id),
      ],
    },
    seatRepository: { leaveSeat, reserveSeat, reclaimSeat },
    autoCloseService: { recordActivity },
    userRoomRepository: { clearUserRoom },
    presenceTracker,
    statusCoalescer: { submit },
    cascadeRelay: null,
    redis: {},
    // realtime-22: absent by default (origin / single-instance → retention on);
    // set isEdgeRoom to model a cross-region edge falling back to immediate leave.
    cascadeCoordinator:
      opts.isEdgeRoom === undefined
        ? undefined
        : { isEdgeRoom: () => opts.isEdgeRoom },
  } as unknown as AppContext;

  const socket = {
    id: LEAVER,
    data: { user: { id: LEAVER_ID } },
    nsp: {
      sockets: new Map(
        (opts.siblingSockets ?? []).map((s) => [s.id, { connected: s.connected }]),
      ),
    },
    to: () => ({ emit }),
    leave: vi.fn((_room: string) => {
      members.delete(LEAVER);
    }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;

  return {
    context,
    socket,
    submit,
    recordActivity,
    clearUserRoom,
    clearClientRoom,
    emit,
    leaveSeat,
    reserveSeat,
    reclaimSeat,
  };
}

async function captureStatus(
  members: Set<string>,
  viaDisconnect: boolean,
  opts: HarnessOpts = {},
) {
  const h = harness(members, opts);
  const count = await finalizeLeave(h.socket, h.context, ROOM, { viaDisconnect });
  // realtime-02: the leave path now buffers the status via the coalescer.
  return { count, status: h.submit.mock.calls[0]?.[1], h };
}

/** Event names emitted to the room during the leave (seat:cleared / room:userLeft). */
function emittedEvents(emit: ReturnType<typeof vi.fn>): string[] {
  return emit.mock.calls.map((c) => c[0] as string);
}

describe("finalizeLeave — symmetric leave/disconnect (Cause A / H3)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("explicit leave excludes the leaver from the count (others remain → is_live true)", async () => {
    const { count, status } = await captureStatus(new Set([LEAVER, "sock-other"]), false);
    expect(count).toBe(1);
    expect(status).toMatchObject({ is_live: true, participant_count: 1 });
  });

  it("disconnect (socket already removed) yields the SAME count as explicit leave", async () => {
    // Leaver pre-removed, modeling Socket.IO clearing rooms before `disconnect`.
    const { count, status } = await captureStatus(new Set(["sock-other"]), true);
    expect(count).toBe(1);
    expect(status).toMatchObject({ is_live: true, participant_count: 1 });
  });

  it("explicit-leave and disconnect produce IDENTICAL backend updates", async () => {
    const leave = await captureStatus(new Set([LEAVER, "sock-other"]), false);
    const disconnect = await captureStatus(new Set(["sock-other"]), true);
    expect(disconnect.status).toEqual(leave.status);
  });

  it("last participant leaving → is_live false, count 0, hosting cleared (the phantom-live fix)", async () => {
    const leave = await captureStatus(new Set([LEAVER]), false); // socket.leave empties it
    expect(leave.count).toBe(0);
    expect(leave.status).toMatchObject({
      is_live: false,
      participant_count: 0,
      hosting_region: null,
      hosting_ip: null,
      hosting_port: null,
    });

    const disconnect = await captureStatus(new Set(), true); // already empty
    expect(disconnect.count).toBe(0);
    expect(disconnect.status).toEqual(leave.status);
  });

  it("both paths record activity and clear the user-room (symmetric teardown)", async () => {
    for (const viaDisconnect of [false, true]) {
      const members = viaDisconnect ? new Set(["x"]) : new Set([LEAVER, "x"]);
      const { h } = await captureStatus(members, viaDisconnect);
      expect(h.recordActivity).toHaveBeenCalledWith(ROOM);
      expect(h.clearUserRoom).toHaveBeenCalledWith(LEAVER_ID, ROOM);
      expect(h.clearClientRoom).toHaveBeenCalledWith(LEAVER);
    }
  });
});

describe("finalizeLeave — the socket is already in another Room", () => {
  beforeEach(() => vi.clearAllMocks());

  it("a late leave of the old Room does not clear the new one", async () => {
    const { h } = await captureStatus(new Set([LEAVER, "sock-other"]), false, {
      clientRoomId: "room-2",
    });
    expect(h.clearClientRoom).not.toHaveBeenCalled();
    expect(h.clearUserRoom).toHaveBeenCalledWith(LEAVER_ID, ROOM);
    expect(h.socket.leave).toHaveBeenCalledWith(ROOM);
    expect(emittedEvents(h.emit)).toEqual(["room:userLeft"]);
  });
});

describe("finalizeLeave — seat reservation across reconnect (realtime-22 reworked)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reserves a SEATED user's slot on disconnect but STILL emits the visible leave (seat:cleared + room:userLeft), skipping leaveSeat", async () => {
    // Others remain so the room stays live; the leaver held seat 3.
    const { h } = await captureStatus(new Set(["sock-other"]), true, {
      reservedIndices: [3],
    });
    expect(h.reserveSeat).toHaveBeenCalledWith(ROOM, String(LEAVER_ID), expect.any(Number));
    expect(h.leaveSeat).not.toHaveBeenCalled();
    // Reservation is Redis-only: every client renders a normal leave — no
    // event is suppressed (suppression was the ghost-seat root cause).
    expect(emittedEvents(h.emit)).toEqual(
      expect.arrayContaining(["seat:cleared", "room:userLeft"]),
    );
  });

  it("still reconciles presence/count while a seat is reserved (socket IS gone)", async () => {
    const { count, status } = await captureStatus(new Set(["sock-other"]), true, {
      reservedIndices: [3],
    });
    expect(count).toBe(1);
    expect(status).toMatchObject({ is_live: true, participant_count: 1 });
  });

  it("a NON-seated disconnect falls through to the normal leave (emits room:userLeft)", async () => {
    // reserveSeat returns [] (default) → not retained.
    const { h } = await captureStatus(new Set(["sock-other"]), true);
    expect(h.reserveSeat).toHaveBeenCalled();
    expect(h.leaveSeat).toHaveBeenCalled();
    expect(emittedEvents(h.emit)).toContain("room:userLeft");
  });

  it("emits one seat:cleared per reserved index on disconnect", async () => {
    const { h } = await captureStatus(new Set(["sock-other"]), true, {
      reservedIndices: [3],
    });
    const clearedCalls = (h.emit as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c: unknown[]) => c[0] === "seat:cleared",
    );
    expect(clearedCalls).toHaveLength(1);
    expect(clearedCalls[0]![1]).toEqual({ seatIndex: 3, userId: LEAVER_ID });
  });

  it("an EXPLICIT leave never reserves, even when seated (they meant to leave)", async () => {
    const { h } = await captureStatus(new Set([LEAVER, "sock-other"]), false, {
      reservedIndices: [3],
      leaveResult: { success: true, seatIndex: 3, clearedSeatIndices: [3] },
    });
    expect(h.reserveSeat).not.toHaveBeenCalled();
    expect(h.leaveSeat).toHaveBeenCalled();
    expect(emittedEvents(h.emit)).toEqual(
      expect.arrayContaining(["seat:cleared", "room:userLeft"]),
    );
  });

  it("RESOLVES (never rejects) when the adapter fetchSockets times out — the crash-storm regression (msab-crash-drain 02)", async () => {
    // 2026-07-21: this rejection escaped finalizeLeave → handleDisconnect →
    // an unhandledRejection per disconnect; ≥5/30s tripped index.ts's circuit
    // breaker and killed the surviving instance during every fleet roll.
    // msab-load-stability 01: presence uses fetchSocketsSafe, so the cross-node
    // rejection degrades to the LOCAL socket view instead of failing reconcile —
    // the leave resolves with the local count and status submit proceeds.
    const h = harness(new Set(["sock-other"]), { fetchSocketsRejects: true });
    const count = await finalizeLeave(h.socket, h.context, ROOM, { viaDisconnect: true });
    expect(count).toBe(1);
    expect(h.submit).toHaveBeenCalled();
    expect(h.recordActivity).toHaveBeenCalledWith(ROOM);
    expect(h.clearUserRoom).toHaveBeenCalledWith(LEAVER_ID, ROOM);
    expect(h.clearClientRoom).toHaveBeenCalledWith(LEAVER);
    expect(emittedEvents(h.emit)).toContain("room:userLeft");
  });

  it("a cross-region EDGE disconnect falls back to immediate release (no cross-region kick)", async () => {
    const { h } = await captureStatus(new Set(["sock-other"]), true, {
      isEdgeRoom: true,
      reservedIndices: [3], // would-be held, but the edge gate skips reserve entirely
      leaveResult: { success: true, seatIndex: 3, clearedSeatIndices: [3] },
    });
    expect(h.reserveSeat).not.toHaveBeenCalled();
    expect(h.leaveSeat).toHaveBeenCalled();
    expect(emittedEvents(h.emit)).toEqual(
      expect.arrayContaining(["seat:cleared", "room:userLeft"]),
    );
  });
});

describe("finalizeLeave — stale socket while the user is live on a newer socket (room-47, 2026-08-28)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("a ping-timeout of the OLD socket does NOT touch the seat, the roster, or the user-room mapping", async () => {
    const { h, count } = await captureStatus(new Set(["sock-other", "sock-new"]), true, {
      reservedIndices: [3], // the user IS seated — the old design would mark it disconnected
      siblingSockets: [{ id: "sock-new", connected: true }],
    });
    expect(count).toBeNull();
    expect(h.reserveSeat).not.toHaveBeenCalled();
    expect(h.leaveSeat).not.toHaveBeenCalled();
    expect(h.clearUserRoom).not.toHaveBeenCalled();
    expect(h.submit).not.toHaveBeenCalled();
    expect(emittedEvents(h.emit)).toEqual([]);
    // Only this socket's own tracking is dropped.
    expect(h.clearClientRoom).toHaveBeenCalledWith(LEAVER);
  });

  it("a sibling socket that is itself DEAD does not count — the leave runs in full", async () => {
    const { h } = await captureStatus(new Set(["sock-other"]), true, {
      reservedIndices: [3],
      siblingSockets: [{ id: "sock-dead", connected: false }],
    });
    expect(h.reserveSeat).toHaveBeenCalled();
    expect(emittedEvents(h.emit)).toEqual(
      expect.arrayContaining(["seat:cleared", "room:userLeft"]),
    );
  });

  it("an EXPLICIT leave always runs in full, even with a live sibling (multi-device: they meant to leave)", async () => {
    const { h } = await captureStatus(new Set(["sock-other", "sock-new"]), false, {
      siblingSockets: [{ id: "sock-new", connected: true }],
      leaveResult: { success: true, seatIndex: 3, clearedSeatIndices: [3] },
    });
    expect(h.leaveSeat).toHaveBeenCalled();
    expect(h.clearUserRoom).toHaveBeenCalledWith(LEAVER_ID, ROOM);
    expect(emittedEvents(h.emit)).toContain("room:userLeft");
  });
});

describe("finalizeLeave — drops the Lucky Number pick on seat loss (lucky-number/03)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("explicit leave with a released seat drops the pick", async () => {
    await captureStatus(new Set([LEAVER, "sock-other"]), false, {
      leaveResult: { success: true, seatIndex: 3, clearedSeatIndices: [3] },
    });
    expect(mockDropLuckyNumberPick).toHaveBeenCalledWith(
      expect.anything(),
      ROOM,
      String(LEAVER_ID),
    );
  });

  it("disconnect with a reserved seat drops the pick", async () => {
    await captureStatus(new Set(["sock-other"]), true, { reservedIndices: [2] });
    expect(mockDropLuckyNumberPick).toHaveBeenCalledWith(
      expect.anything(),
      ROOM,
      String(LEAVER_ID),
    );
  });

  it("does NOT drop the pick when the leaver held no seat", async () => {
    await captureStatus(new Set([LEAVER, "sock-other"]), false);
    expect(mockDropLuckyNumberPick).not.toHaveBeenCalled();
  });
});

describe("finalizeLeave — the freed Seat's mic on the user's other device", () => {
  beforeEach(() => vi.clearAllMocks());

  function mic(id: string) {
    const onTransportClose: Array<() => void> = [];
    const producer = {
      id,
      closed: false,
      appData: { userId: LEAVER_ID, source: "mic" },
      on: (event: string, h: () => void) => void (event === "transportclose" && onTransportClose.push(h)),
      close: vi.fn(() => {
        producer.closed = true;
      }),
      dieWithTransport: () => {
        producer.closed = true;
        for (const h of onTransportClose) h();
      },
    };
    return producer;
  }

  /** The leaver's own device, plus `otherDevice` still in the Room. */
  async function leave(opts: HarnessOpts & { viaDisconnect?: boolean; otherDevice?: boolean }) {
    const h = harness(new Set([LEAVER, "sock-other"]), opts);
    const own = mic("mic-own");
    const other = mic("mic-other");
    const mics = opts.otherDevice ? [own, other] : [own];
    const client = (id: string) => ({
      userId: LEAVER_ID,
      transports: new Map([["t-own", "producer"]]),
      producers: new Map([["mic", id]]),
      isSpeaker: true,
    });
    const clients = opts.otherDevice ? [client("mic-own"), client("mic-other")] : [client("mic-own")];
    const transport = { closed: false, close: () => own.dieWithTransport() };
    const room = {
      kind: "audio",
      getTransport: () => transport,
      getProducer: (id: string) => mics.find((m) => m.id === id),
      openMicsOf: () => mics.filter((m) => !m.closed),
    };
    Object.assign(h.context, {
      io: { to: () => ({ emit: h.emit }) },
      broadcastController: { onSpeakerChange: vi.fn() },
    });
    Object.assign(h.context.roomManager, { getRoom: () => room });
    Object.assign(h.context.clientManager, {
      getClient: () => clients[0],
      getClientsInRoom: () => clients,
    });
    reactOnProducerClose(own as never, clients[0] as never, "mic", false, h.socket, ROOM, h.context);

    await finalizeLeave(h.socket, h.context, ROOM, { viaDisconnect: opts.viaDisconnect ?? false });
    return { own, other, otherClient: clients[1], events: h.emit.mock.calls };
  }

  const seated = { leaveResult: { success: true, seatIndex: 3, clearedSeatIndices: [3] } };

  it("is closed when an explicit leave frees the Seat", async () => {
    const { other, otherClient, events } = await leave({ ...seated, otherDevice: true });

    expect(other.closed).toBe(true);
    expect(otherClient!.producers.size).toBe(0);
    expect(events.filter(([event]) => event === "audio:producerClosed").map(([, data]) => data)).toEqual([
      { producerId: "mic-own", userId: LEAVER_ID },
      { producerId: "mic-other", userId: LEAVER_ID },
    ]);
  });

  it.each([
    ["the Seat is only reserved", { viaDisconnect: true, reservedIndices: [3] }],
    ["the user held no Seat", {}],
  ])("stays open when %s", async (_name, opts) => {
    const { other } = await leave({ ...opts, otherDevice: true });

    expect(other.closed).toBe(false);
  });

  it("an ordinary leave with one device sends exactly the events it always did", async () => {
    const { own, events } = await leave(seated);

    expect(own.close).not.toHaveBeenCalled();
    expect(events).toEqual([
      ["audio:producerClosed", { producerId: "mic-own", userId: LEAVER_ID }],
      ["seat:cleared", { seatIndex: 3, userId: LEAVER_ID }],
      ["room:userLeft", { userId: LEAVER_ID }],
    ]);
  });
});

describe("finalizeLeave — a disconnect that outlived the move of its Room", () => {
  beforeEach(() => vi.clearAllMocks());

  it("touches nothing when the user is already back on the new box", async () => {
    const { h, count } = await captureStatus(new Set(["sock-other", "sock-new-box"]), true, {
      claimReleased: () => true,
      reservedIndices: [3],
    });
    expect(count).toBeNull();
    expect(h.reserveSeat).not.toHaveBeenCalled();
    expect(h.leaveSeat).not.toHaveBeenCalled();
    expect(h.clearUserRoom).not.toHaveBeenCalled();
    expect(emittedEvents(h.emit)).toEqual([]);
    expect(h.clearClientRoom).toHaveBeenCalledWith(LEAVER);
  });

  it("still reserves the Seat when the user is not back yet", async () => {
    const { h } = await captureStatus(new Set(["sock-other"]), true, {
      claimReleased: () => true,
      reservedIndices: [3],
    });
    expect(h.reserveSeat).toHaveBeenCalled();
    expect(h.clearUserRoom).toHaveBeenCalledWith(LEAVER_ID, ROOM);
  });

  it("gives the Seat back when the user returned while it was being reserved", async () => {
    const members = new Set(["sock-other"]);
    const h = harness(members, { claimReleased: () => true, reservedIndices: [3] });
    h.reserveSeat.mockImplementation(async () => {
      members.add("sock-new-box");
      return [3];
    });

    await finalizeLeave(h.socket, h.context, ROOM, { viaDisconnect: true });

    expect(h.reclaimSeat).toHaveBeenCalledWith(
      ROOM,
      String(LEAVER_ID),
      expect.any(Number),
      expect.any(Number),
    );
    expect(h.clearUserRoom).not.toHaveBeenCalled();
    expect(emittedEvents(h.emit)).toEqual([]);
  });

  it("does not ask the fleet while this box still owns the Room", async () => {
    const { h } = await captureStatus(new Set(["sock-new-box"]), true, { reservedIndices: [3] });
    expect(h.reserveSeat).toHaveBeenCalled();
    expect(emittedEvents(h.emit)).toContain("room:userLeft");
  });
});

describe("finalizeLeave — onLeft", () => {
  it("comes after the Seat, the user record and the roster events, and before the count", async () => {
    const h = harness(new Set(["sock-other"]), { reservedIndices: [3] });
    const order: string[] = [];
    h.reserveSeat.mockImplementation(async () => (order.push("seat"), [3]));
    h.clearUserRoom.mockImplementation(async () => void order.push("record"));
    h.emit.mockImplementation((event: string) => void order.push(event));
    vi.spyOn(h.context.presenceTracker, "reconcile").mockImplementation(async () => {
      order.push("count");
      return 1;
    });

    await finalizeLeave(h.socket, h.context, ROOM, {
      viaDisconnect: true,
      onLeft: () => order.push("left"),
    });

    expect(order).toEqual(["seat", "record", "seat:cleared", "room:userLeft", "left", "count"]);
  });
});
