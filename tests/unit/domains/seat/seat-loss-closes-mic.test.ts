import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@src/infrastructure/metrics.js", () => ({
  metrics: {
    eventsTotal: { inc: vi.fn() },
    eventLatency: { observe: vi.fn() },
    seatRoomGateRejections: { inc: vi.fn() },
    mediaRoomGateRejections: { inc: vi.fn() },
    mediaSeatGateRejections: { inc: vi.fn() },
    redisDegradations: { inc: vi.fn() },
  },
}));
vi.mock("@src/domains/media/routerManager.js", () => ({ RouterManager: vi.fn() }));
vi.mock("@src/domains/seat/vip.guard.js", () => ({
  isVipAntiKickProtected: vi.fn().mockResolvedValue(false),
}));

import { ClientManager } from "@src/client/clientManager.js";
import { SeatRepository } from "@src/domains/seat/seat.repository.js";
import { primeRoomOwner } from "@src/domains/seat/seat.owner.js";
import { registerSeatHandlers } from "@src/domains/seat/seat.handler.js";
import { mediaHandler } from "@src/domains/media/media.handler.js";
import { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import { RouterManager } from "@src/domains/media/routerManager.js";
import { AUDIO_ROOM_MEDIA_PROFILE } from "@src/domains/media/room-media-profile.js";
import { logger } from "@src/infrastructure/logger.js";
import { Errors } from "@src/shared/errors.js";

const ROOM = "room-1";
const OWNER = 1;
const SPEAKER = 7;
const OTHER = 8;

type Ack = { success: boolean; error?: string; data?: unknown };
type Handler = (payload: unknown, ack?: (result: Ack) => void) => Promise<void>;
type Sent = { event: string; data: unknown; to: "everyone" | "others" };

// Commands run and answer in the order they were sent, as on one real connection.
// While `held`, answers wait for `answer()`.
class OrderedRedis {
  readonly seats = new Map<string, { userId: string }>();
  held = false;
  private readonly waiting: Array<() => void> = [];

  defineCommand = vi.fn();

  answer(count: number): void {
    for (const reply of this.waiting.splice(0, count)) reply();
  }

  get waitingCount(): number {
    return this.waiting.length;
  }

  private send<T>(run: () => T): Promise<T> {
    return new Promise((resolve) => {
      this.waiting.push(() => resolve(run()));
      if (!this.held) this.answer(1);
    });
  }

  private vacate(userId: string, except?: string): number[] {
    const cleared: number[] = [];
    for (const [index, seat] of [...this.seats]) {
      if (seat.userId === userId && index !== except) {
        this.seats.delete(index);
        cleared.push(Number(index));
      }
    }
    return cleared;
  }

  seatLeave = vi.fn((_seats: string, _userSeat: string, userId: string) =>
    this.send(() => {
      const cleared = this.vacate(userId);
      return JSON.stringify(
        cleared.length > 0
          ? { success: true, seatIndex: cleared[0], clearedSeatIndices: cleared }
          : { success: false, error: "NOT_SEATED" },
      );
    }),
  );

  seatTake = vi.fn((_s: string, _l: string, _u: string, index: string, userId: string) =>
    this.send(() => {
      if (this.seats.has(index)) return JSON.stringify({ success: false, error: "SEAT_TAKEN" });
      const cleared = this.vacate(userId, index);
      this.seats.set(index, { userId });
      return JSON.stringify({
        success: true,
        seatIndex: Number(index),
        ...(cleared.length > 0 && { clearedSeatIndices: cleared }),
      });
    }),
  );

  seatAssign = vi.fn((_s: string, _l: string, _u: string, index: string, userId: string) =>
    this.send(() => {
      const occupant = this.seats.get(index)?.userId;
      const cleared = this.vacate(userId, index);
      this.seats.set(index, { userId });
      return JSON.stringify({
        success: true,
        seatIndex: Number(index),
        ...(occupant !== undefined && occupant !== userId && { displacedUserId: occupant }),
        ...(cleared.length > 0 && { clearedSeatIndices: cleared }),
      });
    }),
  );

  hgetall = vi.fn((_key: string) =>
    this.send(() =>
      Object.fromEntries([...this.seats].map(([i, s]) => [i, JSON.stringify(s)])),
    ),
  );

  hdel = vi.fn(() => this.send(() => 1));
}

type FakeProducer = {
  id: string;
  closed: boolean;
  appData: { userId: number; source: string; viaReversePipe?: boolean };
  on: (event: string, handler: () => void) => void;
  observer: { on: (event: string, handler: () => void) => void };
  close: () => void;
  dieWithTransport: () => void;
};

// As in mediasoup: a bare close() fires only the observer's `close`.
function makeProducer(id: string, appData: FakeProducer["appData"]): FakeProducer {
  const transportClose: Array<() => void> = [];
  const observerClose: Array<() => void> = [];
  const end = (first: Array<() => void>) => {
    if (producer.closed) return;
    producer.closed = true;
    for (const handler of [...first, ...observerClose]) handler();
  };
  const producer: FakeProducer = {
    id,
    closed: false,
    appData,
    on: (event, handler) => void (event === "transportclose" && transportClose.push(handler)),
    observer: {
      on: (event, handler) => void (event === "close" && observerClose.push(handler)),
    },
    close: vi.fn(() => end([])),
    dieWithTransport: () => end(transportClose),
  };
  return producer;
}

/** Steps of audio:produce a test can hold open: worker calls that take real time. */
type Step = "produce" | "observe" | "pipe";

async function setup(kind: "audio" | "livestream" = "audio") {
  primeRoomOwner(ROOM, String(OWNER));
  const redis = new OrderedRedis();
  const clientManager = new ClientManager();
  const sent: Sent[] = [];
  const recordTo = (to: Sent["to"]) => ({
    emit: (event: string, data: unknown) => void sent.push({ event, data, to }),
  });
  const nsp = { to: () => recordTo("everyone") };

  const producers = new Map<string, FakeProducer>();
  const holding = new Set<Step>();
  const held: Array<{ step: Step; release: () => void }> = [];
  const pass = (step: Step) =>
    holding.has(step)
      ? new Promise<void>((resolve) => held.push({ step, release: resolve }))
      : Promise.resolve();
  const release = async (index = 0) => {
    held.splice(index, 1)[0]!.release();
    await settle();
  };

  let produced = 0;
  const transport = {
    closed: false,
    produce: async ({ appData }: { appData: FakeProducer["appData"] }) => {
      const producer = makeProducer(`new-${appData.source}-${++produced}`, appData);
      await pass("produce");
      return producer;
    },
  };
  vi.mocked(RouterManager).mockImplementation(
    () =>
      ({
        router: {},
        worker: { pid: 1 },
        audioObserver: { addProducer: () => pass("observe") },
        initialize: async () => {},
        getTransport: () => transport,
        getProducer: (id: string) => producers.get(id),
        registerProducer: (producer: FakeProducer) => void producers.set(producer.id, producer),
      }) as never,
  );
  const cluster = new RoomMediaCluster(
    {
      getLeastLoadedWorker: () => ({ pid: 1 }),
      getWebRtcServer: () => null,
      incrementRouterCount: () => {},
    } as never,
    logger,
    { ...AUDIO_ROOM_MEDIA_PROFILE, kind },
  );
  await cluster.initialize();
  const register = cluster.registerProducer.bind(cluster);
  cluster.registerProducer = async (...args) => {
    await register(...args);
    await pass("pipe");
  };

  const context = {
    io: nsp,
    redis,
    clientManager,
    seatRepository: new SeatRepository(redis as never),
    roomManager: {
      getRoom: (): unknown => cluster,
      state: { get: async () => ({ seatCount: 15 }) },
    },
    userSocketRepository: {},
    autoCloseService: { recordActivity: async () => {} },
    broadcastController: { onSpeakerChange: vi.fn(), isBroadcasting: () => false },
    cascadeCoordinator: null as unknown,
    cascadeRelay: null,
  };

  function join(userId: number, socketId = `socket-${userId}`) {
    const handlers = new Map<string, Handler>();
    const socket = {
      id: socketId,
      data: { user: { id: userId } },
      rooms: new Set([socketId, ROOM]),
      nsp,
      to: () => recordTo("others"),
      local: { to: () => recordTo("others") },
      on: (event: string, handler: Handler) => void handlers.set(event, handler),
    };
    clientManager.addClient(socket as never);
    clientManager.setClientRoom(socketId, ROOM);
    registerSeatHandlers(socket as never, context as never);
    mediaHandler(socket as never, context as never);

    const client = clientManager.getClient(socketId)!;
    const emit = async (event: string, payload: object = {}): Promise<Ack> => {
      let result: Ack | undefined;
      await handlers.get(event)!({ roomId: ROOM, ...payload }, (r) => {
        result = r;
      });
      return result!;
    };
    return {
      client,
      emit,
      produceMic: () =>
        emit("audio:produce", {
          transportId: "123e4567-e89b-12d3-a456-426614174001",
          kind: "audio",
          rtpParameters: { codecs: [] },
          source: "mic",
        }),
      hold: (source: "mic" | "music") => {
        const producer = makeProducer(`${source}-${socketId}`, { userId, source });
        void register(producer as never);
        client.producers.set(source, producer.id);
        client.isSpeaker = true;
        return producer;
      },
    };
  }

  const sentOf = (event: string) => sent.filter((s) => s.event === event);
  return { redis, context, clientManager, producers, register, holding, held, release, sent, sentOf, join };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => vi.clearAllMocks());

describe("seat:leave closes the mic", () => {
  it("closes it on every client the user has in the Room and tells the listeners", async () => {
    const { redis, join, sentOf, context } = await setup();
    redis.seats.set("3", { userId: String(SPEAKER) });
    const phone = join(SPEAKER, "phone");
    const tablet = join(SPEAKER, "tablet");
    const mics = [phone.hold("mic"), tablet.hold("mic")];

    expect(await phone.emit("seat:leave")).toEqual({ success: true });

    expect(mics.map((m) => m.closed)).toEqual([true, true]);
    for (const { client } of [phone, tablet]) {
      expect(client.producers.has("mic")).toBe(false);
      expect(client.isSpeaker).toBe(false);
    }
    expect(sentOf("audio:producerClosed")).toEqual([
      { event: "audio:producerClosed", data: { producerId: "mic-phone", userId: SPEAKER }, to: "everyone" },
      { event: "audio:producerClosed", data: { producerId: "mic-tablet", userId: SPEAKER }, to: "everyone" },
    ]);
    expect(context.broadcastController.onSpeakerChange).toHaveBeenCalledExactlyOnceWith(ROOM);
  });
});

describe("seat:leave spares everything that is not the lost Seat's mic", () => {
  it("leaves the DJ's music playing: a DJ needs no Seat", async () => {
    const { redis, join, sentOf } = await setup();
    redis.seats.set("3", { userId: String(SPEAKER) });
    const dj = join(SPEAKER);
    const mic = dj.hold("mic");
    const music = dj.hold("music");

    await dj.emit("seat:leave");

    expect(mic.closed).toBe(true);
    expect(music.closed).toBe(false);
    expect([...dj.client.producers]).toEqual([["music", music.id]]);
    expect(dj.client.isSpeaker).toBe(true);
    expect(sentOf("audio:producerClosed").map((s) => s.data)).toEqual([
      { producerId: mic.id, userId: SPEAKER },
    ]);
  });

  it("leaves other speakers' mics open", async () => {
    const { redis, join } = await setup();
    redis.seats.set("3", { userId: String(SPEAKER) });
    const other = join(OTHER).hold("mic");

    await join(SPEAKER).emit("seat:leave");

    expect(other.closed).toBe(false);
  });

  it("does not touch the mic when the user held no Seat", async () => {
    const { join } = await setup();
    const speaker = join(SPEAKER);
    const mic = speaker.hold("mic");

    expect(await speaker.emit("seat:leave")).toEqual({ success: false, error: Errors.NOT_SEATED });
    expect(mic.closed).toBe(false);
  });

  it("does not touch the mic in a Livestream Room", async () => {
    const { redis, join, sentOf } = await setup("livestream");
    redis.seats.set("0", { userId: String(OWNER) });
    const host = join(OWNER);
    const mic = host.hold("mic");

    expect(await host.emit("seat:leave")).toEqual({ success: true });

    expect(mic.closed).toBe(false);
    expect(sentOf("audio:producerClosed")).toEqual([]);
  });

  it("does not touch the mic when the user moves to another Seat", async () => {
    const { redis, join, sentOf } = await setup();
    redis.seats.set("3", { userId: String(SPEAKER) });
    const speaker = join(SPEAKER);
    const mic = speaker.hold("mic");

    expect(await speaker.emit("seat:take", { seatIndex: 5 })).toEqual({ success: true });

    expect(sentOf("seat:cleared")).toHaveLength(1);
    expect(mic.closed).toBe(false);
    expect(speaker.client.producers.get("mic")).toBe(mic.id);
  });
});

describe("seat:leave racing a mic", () => {
  it("keeps the new mic when a take and a produce land while the leave is still finishing", async () => {
    const { redis, join, producers, sentOf } = await setup();
    redis.seats.set("3", { userId: String(SPEAKER) });
    const speaker = join(SPEAKER);
    const oldMic = speaker.hold("mic");

    // The client does not wait for any answer: leave, take and produce are all
    // on the wire before Redis has answered the leave.
    redis.held = true;
    const left = speaker.emit("seat:leave");
    const taken = speaker.emit("seat:take", { seatIndex: 3 });
    await settle();
    const producing = speaker.produceMic();
    await settle();
    expect(redis.waitingCount).toBe(3);

    // All three answers in one read. The leave's own later Redis calls stay
    // unanswered, so the produce overtakes anything the leave still awaits.
    redis.answer(3);
    await settle();
    const newId = speaker.client.producers.get("mic");
    expect(newId).toBe("new-mic-1");
    expect(redis.waitingCount).toBeGreaterThan(0);

    redis.held = false;
    redis.answer(redis.waitingCount);
    await settle();
    expect(await left).toEqual({ success: true });
    expect(await taken).toEqual({ success: true });
    expect(await producing).toEqual({ success: true, data: { id: newId } });

    expect(oldMic.closed).toBe(true);
    expect(producers.get(newId!)!.closed).toBe(false);
    expect(speaker.client.producers.get("mic")).toBe(newId);
    expect(speaker.client.isSpeaker).toBe(true);
    expect(sentOf("audio:producerClosed").map((s) => s.data)).toEqual([
      { producerId: oldMic.id, userId: SPEAKER },
    ]);
  });

  it("keeps the new mic in the plain sequence: leave, take, produce", async () => {
    const { redis, join, producers } = await setup();
    redis.seats.set("3", { userId: String(SPEAKER) });
    const speaker = join(SPEAKER);
    speaker.hold("mic");

    await speaker.emit("seat:leave");
    await speaker.emit("seat:take", { seatIndex: 3 });
    expect((await speaker.produceMic()).success).toBe(true);
    await settle();

    expect(producers.get(speaker.client.producers.get("mic")!)!.closed).toBe(false);
  });

  describe.each<[string, Step]>([
    ["the worker is still creating it", "produce"],
    ["it is tracked but the Room does not know it yet", "observe"],
    ["it is being piped", "pipe"],
  ])("when the Seat is lost while %s", (_name, step) => {
    it("closes the mic, says so once, never announces it and answers NOT_SEATED", async () => {
      const { redis, join, holding, held, release, producers, sentOf } = await setup();
      redis.seats.set("3", { userId: String(SPEAKER) });
      const speaker = join(SPEAKER);

      holding.add(step);
      const producing = speaker.produceMic();
      await settle();
      expect(held.map((h) => h.step)).toEqual([step]);
      expect(await speaker.emit("seat:leave")).toEqual({ success: true });
      await release();

      expect(await producing).toEqual({ success: false, error: Errors.NOT_SEATED });
      expect(producers.get("new-mic-1")!.closed).toBe(true);
      expect(speaker.client.producers.size).toBe(0);
      expect(speaker.client.isSpeaker).toBe(false);
      expect(sentOf("audio:newProducer")).toEqual([]);
      expect(sentOf("audio:producerClosed")).toEqual([
        { event: "audio:producerClosed", data: { producerId: "new-mic-1", userId: SPEAKER }, to: "everyone" },
      ]);
    });
  });

  // Not while it is being piped: the Room knows it then, so the leave closes it.
  it.each<Step>(["produce", "observe"])(
    "keeps the mic when the user has a Seat again before it is ready (%s)",
    async (step) => {
      const { redis, join, holding, release, producers, sentOf } = await setup();
      redis.seats.set("3", { userId: String(SPEAKER) });
      const speaker = join(SPEAKER);

      holding.add(step);
      const producing = speaker.produceMic();
      await settle();
      await speaker.emit("seat:leave");
      await speaker.emit("seat:take", { seatIndex: 3 });
      await release();

      expect(await producing).toEqual({ success: true, data: { id: "new-mic-1" } });
      expect(producers.get("new-mic-1")!.closed).toBe(false);
      expect(sentOf("audio:newProducer")).toHaveLength(1);
    },
  );

  it("closes a mic that became ready while Redis was still clearing the Seat", async () => {
    const { redis, join, holding, release, producers, sentOf } = await setup();
    redis.seats.set("3", { userId: String(SPEAKER) });
    const speaker = join(SPEAKER);
    holding.add("produce");
    const producing = speaker.produceMic();
    await settle();

    redis.held = true;
    const left = speaker.emit("seat:leave");
    await release();
    expect(redis.waitingCount).toBe(2);
    redis.held = false;
    redis.answer(2);

    expect(await left).toEqual({ success: true });
    expect(await producing).toEqual({ success: false, error: Errors.NOT_SEATED });
    expect(producers.get("new-mic-1")!.closed).toBe(true);
    expect(sentOf("audio:producerClosed")).toHaveLength(1);
    expect(sentOf("audio:newProducer")).toEqual([]);
  });

  it("keeps the mic when the second Seat read fails", async () => {
    const { redis, join, holding, release, producers } = await setup();
    redis.seats.set("3", { userId: String(SPEAKER) });
    const speaker = join(SPEAKER);
    holding.add("pipe");
    const producing = speaker.produceMic();
    await settle();

    redis.hgetall.mockRejectedValueOnce(new Error("READONLY"));
    await release();

    expect((await producing).success).toBe(true);
    expect(producers.get("new-mic-1")!.closed).toBe(false);
  });
});

describe("two mics opened together by one client", () => {
  it.each([
    ["the first is ready first", [0, 0]],
    ["the second is ready first", [1, 0]],
  ])("keeps only the newest when %s", async (_name, order) => {
    const { redis, join, holding, release, producers, sentOf } = await setup();
    redis.seats.set("3", { userId: String(SPEAKER) });
    const speaker = join(SPEAKER);

    holding.add("observe");
    const first = speaker.produceMic();
    await settle();
    const second = speaker.produceMic();
    await settle();
    for (const index of order) await release(index);

    expect(await first).toEqual({ success: false, error: Errors.PRODUCER_NOT_FOUND });
    expect(await second).toEqual({ success: true, data: { id: "new-mic-2" } });
    expect(producers.get("new-mic-1")!.closed).toBe(true);
    expect(producers.get("new-mic-2")!.closed).toBe(false);
    expect([...speaker.client.producers]).toEqual([["mic", "new-mic-2"]]);
    expect(speaker.client.isSpeaker).toBe(true);
    expect(sentOf("audio:producerClosed").map((s) => s.data)).toEqual([
      { producerId: "new-mic-1", userId: SPEAKER },
    ]);
    expect(sentOf("audio:newProducer").map((s) => s.data)).toEqual([
      expect.objectContaining({ producerId: "new-mic-2" }),
    ]);

    await speaker.emit("seat:leave");
    expect(producers.get("new-mic-2")!.closed).toBe(true);
  });

  it("a later re-produce replaces the mic and tells the listeners", async () => {
    const { redis, join, producers, sentOf } = await setup();
    redis.seats.set("3", { userId: String(SPEAKER) });
    const speaker = join(SPEAKER);

    expect((await speaker.produceMic()).success).toBe(true);
    expect((await speaker.produceMic()).success).toBe(true);

    expect([...producers.values()].map((p) => p.closed)).toEqual([true, false]);
    expect(sentOf("audio:producerClosed").map((s) => s.data)).toEqual([
      { producerId: "new-mic-1", userId: SPEAKER },
    ]);
    expect(sentOf("audio:newProducer")).toHaveLength(2);
  });
});

describe("a mic whose transport dies while it is being piped", () => {
  it.each([false, true])("is not announced and opens no reverse pipe (edge: %s)", async (edge) => {
    const { redis, context, join, holding, release, producers, sentOf } = await setup();
    const setupReversePipe = vi.fn().mockResolvedValue(true);
    context.cascadeCoordinator = {
      isEdgeRoom: () => edge,
      setupReversePipe,
      closeReversePipe: vi.fn().mockResolvedValue(undefined),
    };
    redis.seats.set("3", { userId: String(SPEAKER) });
    const speaker = join(SPEAKER);
    holding.add("pipe");
    const producing = speaker.produceMic();
    await settle();

    producers.get("new-mic-1")!.dieWithTransport();
    await release();

    expect(await producing).toEqual({ success: false, error: Errors.PRODUCER_NOT_FOUND });
    expect(speaker.client.producers.size).toBe(0);
    expect(sentOf("audio:newProducer")).toEqual([]);
    expect(setupReversePipe).not.toHaveBeenCalled();
  });
});

describe("a mic this server lost track of", () => {
  it("is still closed after the client joined the same Room again", async () => {
    const { redis, clientManager, register, join, sentOf } = await setup();
    redis.seats.set("3", { userId: String(SPEAKER) });
    const speaker = join(SPEAKER);
    const mic = speaker.hold("mic");
    const music = speaker.hold("music");
    const piped = makeProducer("mic-on-another-instance", {
      userId: SPEAKER,
      source: "mic",
      viaReversePipe: true,
    });
    void register(piped as never);
    const otherMic = join(OTHER).hold("mic");

    clientManager.setClientRoom(speaker.client.socketId, ROOM);
    expect(speaker.client.producers.size).toBe(0);
    await speaker.emit("seat:leave");

    expect([mic, music, piped, otherMic].map((p) => p.closed)).toEqual([true, false, false, false]);
    expect(sentOf("audio:producerClosed").map((s) => s.data)).toEqual([
      { producerId: mic.id, userId: SPEAKER },
    ]);
  });
});

describe("seat:remove closes the mic", () => {
  it("closes it on every client of the removed user, and the owner is told too", async () => {
    const { redis, join, sentOf } = await setup();
    redis.seats.set("3", { userId: String(SPEAKER) });
    const owner = join(OWNER);
    const phone = join(SPEAKER, "phone");
    const tablet = join(SPEAKER, "tablet");
    const ownerMic = owner.hold("mic");
    const mics = [phone.hold("mic"), tablet.hold("mic")];
    const music = phone.hold("music");

    expect(await owner.emit("seat:remove", { userId: SPEAKER })).toEqual({ success: true });

    expect(mics.map((m) => m.closed)).toEqual([true, true]);
    expect(music.closed).toBe(false);
    expect(ownerMic.closed).toBe(false);
    expect(sentOf("seat:cleared").map((s) => s.data)).toEqual([
      { seatIndex: 3, userId: SPEAKER, reason: "removed" },
    ]);
    expect(sentOf("audio:producerClosed")).toEqual(
      mics.map((m) => ({
        event: "audio:producerClosed",
        data: { producerId: m.id, userId: SPEAKER },
        to: "everyone",
      })),
    );
  });
});

describe("seat:assign onto an occupied Seat", () => {
  it("clears the displaced user for everyone, then seats the new one, and closes only the displaced mic", async () => {
    const { redis, join, sent, sentOf } = await setup();
    redis.seats.set("3", { userId: String(SPEAKER) });
    const owner = join(OWNER);
    const phone = join(SPEAKER, "phone");
    const tablet = join(SPEAKER, "tablet");
    const mics = [phone.hold("mic"), tablet.hold("mic")];
    const music = tablet.hold("music");
    const assignedMic = join(OTHER).hold("mic");

    expect(await owner.emit("seat:assign", { userId: OTHER, seatIndex: 3 })).toEqual({
      success: true,
    });

    expect(sent.filter((s) => s.event.startsWith("seat:"))).toEqual([
      { event: "seat:cleared", data: { seatIndex: 3, userId: SPEAKER }, to: "everyone" },
      { event: "seat:updated", data: { seatIndex: 3, userId: OTHER, isMuted: false }, to: "everyone" },
    ]);
    expect(mics.map((m) => m.closed)).toEqual([true, true]);
    expect(music.closed).toBe(false);
    expect(assignedMic.closed).toBe(false);
    expect(sentOf("audio:producerClosed").map((s) => s.data)).toEqual(
      mics.map((m) => ({ producerId: m.id, userId: SPEAKER })),
    );
  });

  it("moves the assigned user from their earlier Seat without touching their mic", async () => {
    const { redis, join, sentOf } = await setup();
    redis.seats.set("2", { userId: String(OTHER) });
    const owner = join(OWNER);
    const mic = join(OTHER).hold("mic");

    await owner.emit("seat:assign", { userId: OTHER, seatIndex: 3 });

    expect(sentOf("seat:cleared").map((s) => s.data)).toEqual([{ seatIndex: 2, userId: OTHER }]);
    expect(mic.closed).toBe(false);
  });

  it("re-assigning a user to their own Seat clears nobody", async () => {
    const { redis, join, sentOf } = await setup();
    redis.seats.set("3", { userId: String(OTHER) });
    const owner = join(OWNER);
    const mic = join(OTHER).hold("mic");

    await owner.emit("seat:assign", { userId: OTHER, seatIndex: 3 });

    expect(sentOf("seat:cleared")).toEqual([]);
    expect(mic.closed).toBe(false);
  });
});
