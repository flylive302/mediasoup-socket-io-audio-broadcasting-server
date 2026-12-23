import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { ClientManager } from "@src/client/clientManager.js";
import { PresenceTracker } from "@src/domains/room/presence-tracker.js";
import { roomHandler } from "@src/domains/room/room.handler.js";
import { UserRoomRepository } from "@src/integrations/laravel/user-room.repository.js";
import { UserSocketRepository } from "@src/integrations/laravel/user-socket.repository.js";
import { handleDisconnect } from "@src/socket/index.js";
import { logger } from "@src/infrastructure/logger.js";
import type { AppContext } from "@src/context.js";

const A = "101";
const B = "202";
const C = "303";
const USER = 7;
const OTHER = 900;

type Received = { event: string; payload: unknown };
type Ack = { success: boolean; error?: string };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Lets every already-resolvable await run. */
const settle = () => new Promise<void>((r) => setImmediate(r));

/** An in-memory Redis with only the commands these paths use. */
class FakeRedis {
  readonly strings = new Map<string, string>();
  readonly sets = new Map<string, Set<string>>();
  readonly reads: string[] = [];
  failReads = false;

  private read(key: string) {
    this.reads.push(key);
    if (this.failReads && key.startsWith("user:")) throw new Error("Command timed out");
  }
  async get(key: string) {
    this.read(key);
    return this.strings.get(key) ?? null;
  }
  async smembers(key: string) {
    this.read(key);
    return [...(this.sets.get(key) ?? [])];
  }
  async ttl() {
    return -2;
  }
  async lpos() {
    return null;
  }
  async setex(key: string, _ttl: number, value: string) {
    this.strings.set(key, value);
    return "OK";
  }
  async del(...keys: string[]) {
    return keys.filter((k) => this.strings.delete(k)).length;
  }
  // The three scripts these paths reach: compare-and-delete of the user's Room,
  // the socket unregister, and the music release (nobody plays here).
  async eval(_script: string, _n: number, key: string, arg: string) {
    if (/^user:\d+:room$/.test(key)) {
      if (this.strings.get(key) !== arg) return 0;
      this.strings.delete(key);
      return 1;
    }
    if (/^user:\d+:sockets$/.test(key)) {
      this.sets.get(key)?.delete(arg);
      return 1;
    }
    return ["denied", ""];
  }
}

class FakeSeats {
  /** Room id → the await that keeps a leave of that Room open. */
  readonly heldLeaves = new Map<string, Promise<void>>();
  /** Room id → the await that keeps a join open between its client Room and socket.join. */
  readonly heldSnapshots = new Map<string, Promise<void>>();
  readonly held = new Map<string, { index: number; reserved: boolean }>();
  private key(roomId: string, userId: string) {
    return `${roomId}:${userId}`;
  }
  seat(roomId: string, userId: number, index: number) {
    this.held.set(this.key(roomId, String(userId)), { index, reserved: false });
  }
  of(roomId: string, userId: number) {
    return this.held.get(this.key(roomId, String(userId)));
  }
  async leaveSeat(roomId: string, userId: string) {
    await this.heldLeaves.get(roomId);
    const seat = this.held.get(this.key(roomId, userId));
    if (!seat) return { success: false, error: "NOT_SEATED" };
    this.held.delete(this.key(roomId, userId));
    return { success: true, seatIndex: seat.index, clearedSeatIndices: [seat.index] };
  }
  async reserveSeat(roomId: string, userId: string) {
    const seat = this.held.get(this.key(roomId, userId));
    if (!seat) return [];
    seat.reserved = true;
    return [seat.index];
  }
  async reclaimSeat(roomId: string, userId: string) {
    const seat = this.held.get(this.key(roomId, userId));
    if (!seat?.reserved) return { reclaimed: false };
    seat.reserved = false;
    return { reclaimed: true, seatIndex: seat.index, isMuted: false };
  }
  async getSeats(roomId: string) {
    await this.heldSnapshots.get(roomId);
    return [];
  }
}

function user(id: number) {
  return { id, name: `User ${id}`, entry_animation_id: null, slides_id: null, equipped_badges: [] };
}

function world() {
  const redis = new FakeRedis();
  const seats = new FakeSeats();
  const counts = new Map<string, number>();
  const sockets = new Map<string, FakeSocket>();
  const clientManager = new ClientManager();
  /** Room id → the await inside its join that stays open until released. */
  const heldEarly = new Map<string, Promise<void>>();
  const heldActivity = new Map<string, Promise<void>>();
  const brokenRooms = new Set<string>();
  const clusters = new Map<string, unknown>();
  let roomFetches = 0;

  const inRooms = (names: string | string[]) => {
    const wanted = Array.isArray(names) ? names : [names];
    return [...sockets.values()].filter((s) => wanted.some((n) => s.rooms.has(n)));
  };
  const io = {
    sockets: { sockets },
    in: (names: string | string[]) => {
      const fetchSockets = async () => {
        roomFetches += 1;
        return inRooms(names);
      };
      return { fetchSockets, local: { fetchSockets } };
    },
    to: (names: string | string[]) => ({
      emit: (event: string, payload: unknown) => {
        for (const s of inRooms(names)) s.received.push({ event, payload });
      },
    }),
  };

  class FakeSocket {
    readonly received: Received[] = [];
    readonly rooms: Set<string>;
    readonly data: { user: ReturnType<typeof user> };
    readonly nsp = { ...io, sockets };
    connected = true;
    private readonly listeners = new Map<string, (p: unknown, ack: (r: Ack) => void) => Promise<void>>();

    constructor(readonly id: string, userId: number) {
      this.rooms = new Set([id]);
      this.data = { user: user(userId) };
    }
    on(event: string, listener: (p: unknown, ack: (r: Ack) => void) => Promise<void>) {
      this.listeners.set(event, listener);
    }
    join(name: string) {
      // Socket.IO turns join() into a no-op once the connection is closed.
      if (this.connected) this.rooms.add(name);
    }
    leave(name: string) {
      this.rooms.delete(name);
    }
    to(name: string) {
      return {
        emit: (event: string, payload: unknown) => {
          for (const s of inRooms(name)) if (s !== this) s.received.push({ event, payload });
        },
      };
    }
    /** What the app sends; resolves with the ack. */
    send(event: "room:join" | "room:leave", roomId: string): Promise<Ack> {
      return new Promise((resolve) => {
        void this.listeners.get(event)!({ roomId }, resolve);
      });
    }
    async drop(reason = "ping timeout") {
      this.connected = false;
      this.rooms.clear();
      sockets.delete(this.id);
      await handleDisconnect(this as never, reason, {
        ...context,
        logger,
        appContext: context,
      } as never);
    }
    events(name: string) {
      return this.received.filter((r) => r.event === name).map((r) => r.payload);
    }
  }

  const state = {
    get: async (roomId: string) => {
      await heldEarly.get(roomId);
      return null;
    },
    save: async () => {},
    adjustParticipantCount: async (roomId: string, delta: number) => {
      counts.set(roomId, (counts.get(roomId) ?? 0) + delta);
      return counts.get(roomId)!;
    },
    reconcileParticipantCount: async (roomId: string, count: number) => {
      counts.set(roomId, count);
      return count;
    },
  };

  const context = {
    io,
    redis,
    redisCache: redis,
    clientManager,
    seatRepository: seats,
    roomManager: {
      state,
      isMovingAway: () => false,
      isClaimReleased: () => false,
      getRoom: (id: string) => clusters.get(id),
      getOrCreateRoom: async (id: string) => {
        if (brokenRooms.has(id)) throw new Error("worker gone");
        const cluster = {
          kind: "audio",
          router: { rtpCapabilities: {} },
          getSourceProducers: () => [],
          getTransport: () => undefined,
          getProducer: () => undefined,
          openMicsOf: () => [],
        };
        clusters.set(id, cluster);
        return cluster;
      },
      livestreamHostOf: () => null,
    },
    autoCloseService: {
      recordActivity: async (id: string) => {
        await heldActivity.get(id);
      },
    },
    userRoomRepository: new UserRoomRepository(redis as never, logger),
    userSocketRepository: new UserSocketRepository(redis as never, logger),
    presenceTracker: new PresenceTracker(io as never, state as never, () => false),
    presenceService: { onDisconnect: vi.fn(async () => {}) },
    statusCoalescer: { submit: vi.fn() },
    broadcastController: { onSpeakerChange: vi.fn() },
    laravelClient: { getMemberRole: async () => null },
    cascadeCoordinator: null,
    cascadeRelay: null,
    roomRegistry: null,
  } as unknown as AppContext;

  function connect(id: string, userId = USER) {
    const socket = new FakeSocket(id, userId);
    sockets.set(id, socket);
    clientManager.addClient(socket as never);
    const key = `user:${userId}:sockets`;
    redis.sets.set(key, (redis.sets.get(key) ?? new Set()).add(id));
    roomHandler(socket as never, context);
    return socket;
  }

  /** The Rooms any connection of USER is in, as Socket.IO sees it. */
  const roomsOfUser = () =>
    [...sockets.values()]
      .filter((s) => s.data.user.id === USER)
      .flatMap((s) => [...s.rooms].filter((r) => r !== s.id));

  function hold(map: Map<string, Promise<void>>, roomId: string) {
    const gate = deferred();
    map.set(roomId, gate.promise);
    return () => {
      map.delete(roomId);
      gate.resolve();
    };
  }

  return {
    redis,
    seats,
    counts,
    clientManager,
    connect,
    roomsOfUser,
    brokenRooms,
    record: () => redis.strings.get(`user:${USER}:room`) ?? null,
    roomFetches: () => roomFetches,
    /** Keeps the join of `roomId` open before it touches the Room. */
    holdJoinEarly: (roomId: string) => hold(heldEarly, roomId),
    /** Keeps the join of `roomId` open once it holds the client's Room and the Seat. */
    holdSnapshot: (roomId: string) => hold(seats.heldSnapshots, roomId),
    /** Keeps a leave of `roomId` open before it has cleared anything. */
    holdLeave: (roomId: string) => hold(seats.heldLeaves, roomId),
    /** Keeps the join (or leave) of `roomId` open after it is in the Room. */
    holdActivity: (roomId: string) => hold(heldActivity, roomId),
  };
}

let w: ReturnType<typeof world>;
beforeEach(() => {
  vi.clearAllMocks();
  w = world();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("one socket: joins and leaves run in the order received", () => {
  it("fast A → B: the late join of A does not put the user back into A", async () => {
    const witness = w.connect("witness", OTHER);
    await witness.send("room:join", A);
    const phone = w.connect("phone");
    const releaseA = w.holdJoinEarly(A);
    const joinA = phone.send("room:join", A);
    const joinB = phone.send("room:join", B);
    await settle();
    releaseA();
    await Promise.all([joinA, joinB]);
    await settle();

    expect(w.roomsOfUser()).toEqual([B]);
    expect(w.record()).toBe(B);
    expect(w.clientManager.getClient("phone")?.roomId).toBe(B);
    expect(w.counts.get(A)).toBe(1);
    expect(w.counts.get(B)).toBe(1);
  });

  it("a leave of A sent while the join of A still runs: the user ends in no Room", async () => {
    const phone = w.connect("phone");
    const releaseA = w.holdJoinEarly(A);
    const joinA = phone.send("room:join", A);
    const leaveA = phone.send("room:leave", A);
    await settle();
    releaseA();
    await Promise.all([joinA, leaveA]);

    expect(w.roomsOfUser()).toEqual([]);
    expect(w.record()).toBeNull();
    expect(w.counts.get(A)).toBe(0);
  });

  it("a leave of A that finishes late clears nothing of B", async () => {
    const phone = w.connect("phone");
    await phone.send("room:join", A);
    const release = w.holdActivity(A);
    const leaveA = phone.send("room:leave", A);
    const joinB = phone.send("room:join", B);
    await settle();
    release();
    await Promise.all([leaveA, joinB]);

    expect(w.roomsOfUser()).toEqual([B]);
    expect(w.record()).toBe(B);
    expect(w.clientManager.getClient("phone")?.roomId).toBe(B);
    expect(w.counts.get(A)).toBe(0);
    expect(w.counts.get(B)).toBe(1);
  });

  it("A → B without a leave: the Seat is freed, the count drops, A sees the leave", async () => {
    const witness = w.connect("witness", OTHER);
    await witness.send("room:join", A);
    const phone = w.connect("phone");
    await phone.send("room:join", A);
    w.seats.seat(A, USER, 3);
    witness.received.length = 0;

    await phone.send("room:join", B);

    expect(w.seats.of(A, USER)).toBeUndefined();
    expect(w.counts.get(A)).toBe(1);
    expect(witness.received).toEqual([
      { event: "seat:cleared", payload: { seatIndex: 3, userId: USER } },
      { event: "room:userLeft", payload: { userId: USER } },
    ]);
    expect(w.roomsOfUser()).toEqual([B]);
  });

  it("a join that throws does not block the next one", async () => {
    const phone = w.connect("phone");
    w.brokenRooms.add(A);

    const [joinA, joinB] = await Promise.all([
      phone.send("room:join", A),
      phone.send("room:join", B),
    ]);

    expect(joinA.success).toBe(false);
    expect(joinB.success).toBe(true);
    expect(w.roomsOfUser()).toEqual([B]);
  });

  it("a refused join (blocked user) does not block the next one", async () => {
    const phone = w.connect("phone");
    vi.spyOn(w.redis, "ttl").mockResolvedValueOnce(3600);

    const [joinA, joinB] = await Promise.all([
      phone.send("room:join", A),
      phone.send("room:join", B),
    ]);

    expect(joinA).toMatchObject({ success: false, error: "room_blocked" });
    expect(joinB.success).toBe(true);
    expect(w.roomsOfUser()).toEqual([B]);
  });
});

describe("one socket: a join that hangs", () => {
  it("is given up after a while, and does nothing when it settles late", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const witness = w.connect("witness", OTHER);
    await witness.send("room:join", A);
    witness.received.length = 0;
    const phone = w.connect("phone");
    const releaseA = w.holdJoinEarly(A);
    const joinA = phone.send("room:join", A);
    const joinB = phone.send("room:join", B);

    await vi.advanceTimersByTimeAsync(10_000);
    expect((await joinB).success).toBe(true);
    expect(w.roomsOfUser()).toEqual([B]);

    releaseA();
    expect((await joinA).success).toBe(false);
    await settle();
    expect(w.roomsOfUser()).toEqual([B]);
    expect(w.record()).toBe(B);
    expect(w.clientManager.getClient("phone")?.roomId).toBe(B);
    expect(w.counts.get(A)).toBe(1);
    expect(witness.events("room:userJoined")).toEqual([]);
  });

  it("is left alone when nothing waits behind it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const phone = w.connect("phone");
    const releaseA = w.holdJoinEarly(A);
    const joinA = phone.send("room:join", A);
    await vi.advanceTimersByTimeAsync(20_000);

    releaseA();
    expect((await joinA).success).toBe(true);
    expect(w.roomsOfUser()).toEqual([A]);
  });

  it("given up after it entered the Room: it is left like any Room, and never announced", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const witness = w.connect("witness", OTHER);
    await witness.send("room:join", A);
    const phone = w.connect("phone");
    witness.received.length = 0;
    const release = w.holdActivity(A);
    const joinA = phone.send("room:join", A);
    const joinB = phone.send("room:join", B);

    await vi.advanceTimersByTimeAsync(10_000);
    release();
    expect((await joinA).success).toBe(false);
    expect((await joinB).success).toBe(true);
    await settle();
    expect(w.roomsOfUser()).toEqual([B]);
    expect(w.record()).toBe(B);
    expect(w.counts.get(A)).toBe(1);
    expect(witness.events("room:userJoined")).toEqual([]);
  });
});

describe("one socket: a leave that hangs", () => {
  it("does not take the user back out of the Room they entered again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const phone = w.connect("phone");
    await phone.send("room:join", A);
    const release = w.holdActivity(A);
    const leaveA = phone.send("room:leave", A);
    const joinA = phone.send("room:join", A);
    await vi.advanceTimersByTimeAsync(10_000);
    release();
    await Promise.all([leaveA, joinA]);
    await settle();

    expect(w.roomsOfUser()).toEqual([A]);
    expect(w.record()).toBe(A);
    expect(w.counts.get(A)).toBe(1);
  });
});

describe("disconnect", () => {
  it.each(["holdJoinEarly", "holdActivity"] as const)(
    "during a join (%s): no member, no count and no record stay behind",
    async (hold) => {
      const phone = w.connect("phone");
      const release = w[hold](A);
      const join = phone.send("room:join", A);
      await settle();
      const gone = phone.drop();
      await settle();
      release();
      await Promise.all([join, gone]);

      expect(w.counts.get(A) ?? 0).toBe(0);
      expect(w.record()).toBeNull();
      expect(w.clientManager.getClient("phone")).toBeUndefined();
      expect(w.clientManager.getClientsInRoom(A)).toEqual([]);
    },
  );

  it("a dead socket in no Room leaves the record of the live socket alone", async () => {
    const dead = w.connect("dead");
    const phone = w.connect("phone");
    await phone.send("room:join", B);

    await dead.drop();

    expect(w.record()).toBe(B);
  });

  it("a dead socket still in A leaves the record of B alone", async () => {
    const dead = w.connect("dead");
    await dead.send("room:join", A);
    const phone = w.connect("phone");
    // The lookup of the user's other sockets fails, so A keeps the dead socket.
    const lookup = vi.spyOn(w.redis, "smembers").mockRejectedValue(new Error("Command timed out"));
    await phone.send("room:join", B);
    await settle();
    lookup.mockRestore();

    await dead.drop();

    expect(w.record()).toBe(B);
    expect(w.counts.get(A)).toBe(0);
  });
});

describe("two sockets of one user", () => {
  it("a leave of A that finishes late leaves the record of B alone", async () => {
    const old = w.connect("old");
    await old.send("room:join", A);
    const release = w.holdLeave(A);
    const leaveA = old.send("room:leave", A);
    await settle();
    const phone = w.connect("phone");
    await phone.send("room:join", B);
    release();
    await leaveA;
    await settle();

    expect(w.record()).toBe(B);
    expect(w.roomsOfUser()).toEqual([B]);
    expect(w.clientManager.getClient("phone")?.roomId).toBe(B);
  });

  it("a dead socket in A and a new one in B: the user ends only in B", async () => {
    const witness = w.connect("witness", OTHER);
    await witness.send("room:join", A);
    const dead = w.connect("dead");
    await dead.send("room:join", A);
    w.seats.seat(A, USER, 3);
    witness.received.length = 0;
    const phone = w.connect("phone");

    const ack = await phone.send("room:join", B);
    await settle();

    expect(ack.success).toBe(true);
    expect(w.roomsOfUser()).toEqual([B]);
    expect(w.record()).toBe(B);
    expect(w.seats.of(A, USER)).toBeUndefined();
    expect(w.counts.get(A)).toBe(1);
    expect(w.counts.get(B)).toBe(1);
    expect(witness.received).toEqual([
      { event: "seat:cleared", payload: { seatIndex: 3, userId: USER } },
      { event: "room:userLeft", payload: { userId: USER } },
    ]);
    expect(dead.events("room:closed")).toEqual([
      { roomId: A, reason: "joined_another_room", timestamp: expect.any(Number) },
    ]);
    expect(phone.events("room:closed")).toEqual([]);

    await dead.drop();
    expect(w.record()).toBe(B);
    expect(w.roomsOfUser()).toEqual([B]);
    expect(w.counts.get(A)).toBe(1);
    expect(w.counts.get(B)).toBe(1);
  });

  it("the same Room on both sockets is a reconnect: nothing is taken away", async () => {
    const dead = w.connect("dead");
    await dead.send("room:join", A);
    w.seats.seat(A, USER, 3);
    const phone = w.connect("phone");

    await phone.send("room:join", A);
    await settle();

    expect(w.roomsOfUser()).toEqual([A, A]);
    expect(w.seats.of(A, USER)).toEqual({ index: 3, reserved: false });
    expect(dead.events("room:closed")).toEqual([]);
    expect(dead.events("room:userLeft")).toEqual([]);

    await dead.drop();
    expect(w.record()).toBe(A);
    expect(w.seats.of(A, USER)).toEqual({ index: 3, reserved: false });
  });

  it.each([
    { newest: A, older: B, endsFirst: A },
    { newest: A, older: B, endsFirst: B },
    { newest: B, older: A, endsFirst: A },
    { newest: B, older: A, endsFirst: B },
  ])("two joins at the same moment end in one Room, the newest ($newest is newest, $endsFirst ends first)", async ({ newest, older, endsFirst }) => {
    const witness = w.connect("witness", OTHER);
    await witness.send("room:join", A);
    const one = w.connect("one");
    const two = w.connect("two");
    const release = { [A]: w.holdActivity(A), [B]: w.holdActivity(B) };
    const joinOlder = one.send("room:join", older);
    await settle();
    const joinNewest = two.send("room:join", newest);
    await settle();
    expect(w.roomsOfUser()).toEqual([older, newest]);
    release[endsFirst]!();
    await settle();
    release[endsFirst === A ? B : A]!();
    expect((await joinNewest).success).toBe(true);
    expect((await joinOlder).success).toBe(false);
    await settle();
    await settle();

    expect(w.roomsOfUser()).toEqual([newest]);
    expect(w.record()).toBe(newest);
    expect(w.counts.get(A)).toBe(newest === A ? 2 : 1);
    expect(w.counts.get(B)).toBe(newest === B ? 1 : 0);
    expect(one.events("room:closed")).toHaveLength(1);
    expect(two.events("room:closed")).toEqual([]);
    expect(witness.events("room:userJoined")).toHaveLength(newest === A ? 1 : 0);
  });

  it("a failed Redis read lets the join succeed", async () => {
    const dead = w.connect("dead");
    await dead.send("room:join", A);
    const phone = w.connect("phone");
    w.redis.failReads = true;

    const ack = await phone.send("room:join", B);
    await settle();

    expect(ack.success).toBe(true);
    expect(w.roomsOfUser()).toContain(B);
  });
});

describe("two sockets of one user: the newest join wins, not the last to finish", () => {
  /** A witness in A, and a Seat there kept for USER, whose connection had dropped. */
  async function seatKeptInA() {
    const witness = w.connect("witness", OTHER);
    await witness.send("room:join", A);
    w.seats.held.set(`${A}:${USER}`, { index: 3, reserved: true });
    return witness;
  }

  it("a slow join of A on the old socket does not throw the user out of B", async () => {
    const old = w.connect("old");
    const releaseA = w.holdJoinEarly(A);
    const joinA = old.send("room:join", A);
    await settle();
    const phone = w.connect("phone");
    expect((await phone.send("room:join", B)).success).toBe(true);
    await settle();
    releaseA();
    const ackA = await joinA;
    await settle();

    expect(w.roomsOfUser()).toEqual([B]);
    expect(w.record()).toBe(B);
    expect(phone.events("room:closed")).toEqual([]);
    expect(ackA.success).toBe(false);
  });

  it("a hung join of an evicted socket does not go on afterwards", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const witness = await seatKeptInA();
    const old = w.connect("old");
    const releaseA = w.holdSnapshot(A);
    const joinA = old.send("room:join", A);
    await settle();
    const phone = w.connect("phone");
    await phone.send("room:join", B);
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    releaseA();
    await joinA;
    await settle();

    expect(w.roomsOfUser()).toEqual([B]);
    expect(w.record()).toBe(B);
    expect(phone.events("room:closed")).toEqual([]);
    expect(witness.events("room:userJoined")).toEqual([]);
  });

  it("A → B → A while the eviction from A still runs: the new Seat in A stays", async () => {
    const dead = w.connect("dead");
    await dead.send("room:join", A);
    const phone = w.connect("phone");
    const releaseEviction = w.holdLeave(A);
    await phone.send("room:join", B);
    await settle();
    const joinA = phone.send("room:join", A).then((ack) => {
      w.seats.seat(A, USER, 5);
      return ack;
    });
    await settle();
    releaseEviction();
    expect((await joinA).success).toBe(true);
    await settle();

    expect(w.seats.of(A, USER)).toEqual({ index: 5, reserved: false });
    expect(w.record()).toBe(A);
    expect(phone.rooms.has(A)).toBe(true);
  });

  it.each([
    ["before it holds the client's Room", "holdJoinEarly"],
    ["once it holds the client's Room and the Seat", "holdSnapshot"],
    ["once it is in the Room", "holdActivity"],
  ] as const)("a join overtaken %s leaves nothing behind", async (_when, hold) => {
    const witness = await seatKeptInA();
    const old = w.connect("old");
    const releaseA = w[hold](A);
    const joinA = old.send("room:join", A);
    await settle();
    const phone = w.connect("phone");
    await phone.send("room:join", B);
    await settle();
    releaseA();
    expect(await joinA).toEqual({ success: false, error: "Not in room" });
    await settle();
    await settle();

    expect(w.clientManager.getClient("old")!.roomId).toBeUndefined();
    expect(w.roomsOfUser()).toEqual([B]);
    expect(w.counts.get(A)).toBe(1);
    expect(w.counts.get(B)).toBe(1);
    expect(w.record()).toBe(B);
    expect(witness.events("room:userJoined")).toEqual([]);
    // A Seat it never touched is only kept for the dropped connection, as before.
    expect(w.seats.of(A, USER)).toEqual(
      hold === "holdJoinEarly" ? { index: 3, reserved: true } : undefined,
    );
    // Otherwise the old tab would try again and win A back.
    expect(old.events("room:closed")).toEqual([
      { roomId: A, reason: "joined_another_room", timestamp: expect.any(Number) },
    ]);
    expect(phone.events("room:closed")).toEqual([]);
  });

  it("an overtaken join leaves nothing behind when the newer one then fails", async () => {
    await seatKeptInA();
    const old = w.connect("old");
    const releaseA = w.holdSnapshot(A);
    const joinA = old.send("room:join", A);
    await settle();
    const phone = w.connect("phone");
    w.brokenRooms.add(B);
    expect((await phone.send("room:join", B)).success).toBe(false);
    releaseA();
    await joinA;
    await settle();

    expect(w.clientManager.getClient("old")!.roomId).toBeUndefined();
    expect(w.seats.of(A, USER)).toBeUndefined();
    expect(w.roomsOfUser()).toEqual([]);
  });

  it("an overtaken join of a socket that stood in another Room: that Room is left too", async () => {
    const old = w.connect("old");
    await old.send("room:join", C);
    const releaseA = w.holdJoinEarly(A);
    const joinA = old.send("room:join", A);
    await settle();
    const phone = w.connect("phone");
    await phone.send("room:join", B);
    await settle();
    releaseA();
    await joinA;
    await settle();

    expect(w.roomsOfUser()).toEqual([B]);
    expect(w.counts.get(C)).toBe(0);
    expect(w.clientManager.getClient("old")!.roomId).toBeUndefined();
  });

  it("an old tab that was joining its own Room again is out of it", async () => {
    const old = w.connect("old");
    await old.send("room:join", A);
    const releaseA = w.holdJoinEarly(A);
    const again = old.send("room:join", A);
    await settle();
    const phone = w.connect("phone");
    await phone.send("room:join", B);
    await settle();
    releaseA();
    await again;
    await settle();

    expect(w.roomsOfUser()).toEqual([B]);
    expect(w.counts.get(A)).toBe(0);
    expect(old.events("room:closed")).toContainEqual(
      expect.objectContaining({ roomId: A, reason: "joined_another_room" }),
    );
  });

  it("the disconnect of an overtaken join keeps the Seat for the reconnect", async () => {
    await seatKeptInA();
    const old = w.connect("old");
    const releaseA = w.holdSnapshot(A);
    const joinA = old.send("room:join", A);
    await settle();
    const phone = w.connect("phone");
    await phone.send("room:join", B);
    const gone = old.drop();
    await settle();
    releaseA();
    await Promise.all([joinA, gone]);
    await settle();

    expect(w.seats.of(A, USER)).toEqual({ index: 3, reserved: true });
    expect(w.record()).toBe(B);
    expect(w.clientManager.getClient("old")).toBeUndefined();
  });

  it("a refused join overtakes nothing", async () => {
    const old = w.connect("old");
    const releaseA = w.holdJoinEarly(A);
    const joinA = old.send("room:join", A);
    await settle();
    vi.spyOn(w.redis, "ttl").mockResolvedValueOnce(3600);
    const phone = w.connect("phone");
    expect((await phone.send("room:join", B)).success).toBe(false);
    releaseA();

    expect((await joinA).success).toBe(true);
    expect(w.roomsOfUser()).toEqual([A]);
  });

  it("reconnect to the same Room while the old join still runs: both go on, the Seat stays", async () => {
    await seatKeptInA();
    const old = w.connect("old");
    const releaseA = w.holdSnapshot(A);
    const joinOld = old.send("room:join", A);
    await settle();
    const phone = w.connect("phone");
    const joinNew = phone.send("room:join", A);
    await settle();
    releaseA();
    expect((await joinNew).success).toBe(true);
    await joinOld;
    await settle();
    expect(phone.events("room:closed")).toEqual([]);

    await old.drop();
    expect(w.roomsOfUser()).toEqual([A]);
    expect(w.seats.of(A, USER)).toEqual({ index: 3, reserved: false });
    expect(w.record()).toBe(A);
  });

  it("A, then B, then A again on a third socket: the first join of A takes no Seat with it", async () => {
    await seatKeptInA();
    const old = w.connect("old");
    const releaseA = w.holdSnapshot(A);
    const joinOld = old.send("room:join", A);
    await settle();
    const second = w.connect("second");
    await second.send("room:join", B);
    await settle();
    const phone = w.connect("phone");
    const joinNew = phone.send("room:join", A);
    await settle();
    releaseA();
    expect((await joinNew).success).toBe(true);
    await joinOld;
    await settle();
    await settle();

    expect(phone.rooms.has(A)).toBe(true);
    expect(w.roomsOfUser()).toEqual([A]);
    expect(w.seats.of(A, USER)).toEqual({ index: 3, reserved: false });
    expect(w.record()).toBe(A);
    expect(w.counts.get(A)).toBe(2);
    expect(w.counts.get(B)).toBe(0);
    expect(phone.events("room:closed")).toEqual([]);
  });

  it("A → B → A → leave, typed fast, with a dead socket in A: nothing of the live socket stays", async () => {
    const dead = w.connect("dead");
    await dead.send("room:join", A);
    w.seats.seat(A, USER, 3);
    const phone = w.connect("phone");
    await Promise.all([
      phone.send("room:join", A),
      phone.send("room:join", B),
      phone.send("room:join", A),
      phone.send("room:leave", A),
    ]);
    await settle();
    await settle();

    expect([...phone.rooms]).toEqual(["phone"]);
    expect(w.clientManager.getClient("phone")!.roomId).toBeUndefined();
    expect(w.seats.of(A, USER)).toBeUndefined();
    expect(w.record()).toBeNull();
    expect(w.counts.get(B)).toBe(0);
    expect(w.counts.get(A)).toBe(dead.rooms.has(A) ? 1 : 0);
  });

  it("the disconnect waits for an eviction under way", async () => {
    const dead = w.connect("dead");
    await dead.send("room:join", A);
    const phone = w.connect("phone");
    const releaseEviction = w.holdLeave(A);
    await phone.send("room:join", B);
    await settle();
    let gone = false;
    const drop = phone.drop().then(() => (gone = true));
    await settle();
    expect(gone).toBe(false);
    releaseEviction();
    await drop;

    expect(w.roomsOfUser()).toEqual([]);
    expect(w.record()).toBeNull();
    expect(w.counts.get(B)).toBe(0);
  });
});

describe("a user with one socket", () => {
  it("the lookup of other sockets never holds up the next join", async () => {
    const phone = w.connect("phone");
    vi.spyOn(w.redis, "smembers").mockReturnValue(new Promise(() => {}));

    expect((await phone.send("room:join", A)).success).toBe(true);
    expect((await phone.send("room:join", B)).success).toBe(true);
    expect(w.roomsOfUser()).toEqual([B]);
  });


  it("a join sends exactly the events it always sent, for one extra Redis read", async () => {
    const witness = w.connect("witness", OTHER);
    await witness.send("room:join", A);
    const phone = w.connect("phone");
    witness.received.length = 0;
    w.redis.reads.length = 0;
    const fetches = w.roomFetches();

    await phone.send("room:join", A);
    await settle();

    expect(witness.received.map((r) => r.event)).toEqual(["room:userJoined"]);
    expect(phone.received).toEqual([]);
    expect(w.redis.reads.filter((k) => k.startsWith("user:"))).toEqual([`user:${USER}:sockets`]);
    // The participant list of the ack, as before.
    expect(w.roomFetches() - fetches).toBe(1);
  });
});
