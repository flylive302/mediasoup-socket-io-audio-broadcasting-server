// Real Redis at MSAB_TEST_REDIS_URL, else REDIS_HOST/REDIS_PORT db 15; skipped LOUDLY when
// none answers. Own ids per test, own keys deleted, never a flush.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createAdapter } from "@socket.io/redis-adapter";
import { Redis } from "ioredis";
import { Server, type Socket } from "socket.io";
import { io as connectClient, type Socket as ClientSocket } from "socket.io-client";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { ClientManager } from "@src/client/clientManager.js";
import type { AppContext } from "@src/context.js";
import { leaveOtherRooms } from "@src/domains/room/leave-other-rooms.js";
import { RoomStateRepository } from "@src/domains/room/roomState.js";
import { SeatRepository } from "@src/domains/seat/seat.repository.js";
import { logger } from "@src/infrastructure/logger.js";
import { UserRoomRepository } from "@src/integrations/laravel/user-room.repository.js";
import { UserSocketRepository } from "@src/integrations/laravel/user-socket.repository.js";

const url =
  process.env.MSAB_TEST_REDIS_URL ??
  `redis://${process.env.REDIS_HOST ?? "127.0.0.1"}:${process.env.REDIS_PORT ?? "6379"}/15`;

let redis: Redis | null = null;

beforeAll(async () => {
  const probe = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 1500 });
  try {
    await probe.connect();
    await probe.ping();
    redis = probe;
  } catch {
    probe.disconnect();
    console.warn(
      `\n⚠️  user-room.redis.test.ts SKIPPED — no Redis at ${url}. ` +
        `Set MSAB_TEST_REDIS_URL to run it.\n`,
    );
  }
});

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(async () => {
  await redis?.quit();
});

let counter = 0;
/** Numbers, like every id Laravel hands out. */
function freshIds() {
  const base = Date.now() * 10 + ++counter;
  const ids = { userId: base, A: `${base}1`, B: `${base}2` };
  cleanups.push(() =>
    redis!.del(
      `user:${ids.userId}:room`,
      `user:${ids.userId}:sockets`,
      ...[ids.A, ids.B].flatMap((room) => [
        `room:${room}:seats`,
        `room:${room}:seat:user:${ids.userId}`,
      ]),
    ),
  );
  return ids;
}

describe("clearUserRoom (real Redis)", () => {
  it("removes the entry that names the Room being left", async (ctx) => {
    if (!redis) return ctx.skip();
    const { userId, A } = freshIds();
    const userRooms = new UserRoomRepository(redis, logger);
    await userRooms.setUserRoom(userId, A);

    expect(await userRooms.clearUserRoom(userId, A)).toBe(true);
    expect(await userRooms.getUserRoom(userId)).toBeNull();
  });

  it("keeps an entry that already names another Room, and its expiry", async (ctx) => {
    if (!redis) return ctx.skip();
    const { userId, A, B } = freshIds();
    const userRooms = new UserRoomRepository(redis, logger);
    await userRooms.setUserRoom(userId, B);

    expect(await userRooms.clearUserRoom(userId, A)).toBe(false);
    expect(await userRooms.getUserRoom(userId)).toBe(B);
    expect(await redis.ttl(`user:${userId}:room`)).toBeGreaterThan(0);
  });
});

describe("one Room at a time across two servers (real Redis adapter)", () => {
  async function startNode(adapterKey: string) {
    const http = createServer();
    const pub = new Redis(url);
    const sub = pub.duplicate();
    // Redis pub/sub is not scoped to a db: without its own key a dev server would join in.
    const io = new Server(http, {
      adapter: createAdapter(pub, sub, { key: adapterKey, requestsTimeout: 2_000 }),
    });
    io.use((socket, next) => {
      socket.data.user = { id: Number(socket.handshake.auth.userId) };
      next();
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      await io.close();
      await Promise.allSettled([pub.quit(), sub.quit()]);
    });
    return { io, port: (http.address() as AddressInfo).port };
  }

  async function connect(node: { io: Server; port: number }, userId: number) {
    const arrived = new Promise<Socket>((resolve) => node.io.once("connection", resolve));
    const client: ClientSocket = connectClient(`http://127.0.0.1:${node.port}`, {
      reconnection: false,
      transports: ["websocket"],
      auth: { userId },
    });
    cleanups.push(() => client.close());
    const received: [string, unknown][] = [];
    client.onAny((name: string, payload: unknown) => received.push([name, payload]));
    return { client, received, socket: await arrived };
  }

  it("takes the old socket out of A on the other server, tells it, and touches nothing else", async (ctx) => {
    if (!redis) return ctx.skip();
    const { userId, A, B } = freshIds();
    const key = `msab-test-one-room-${randomUUID()}`;
    const [here, there] = await Promise.all([startNode(key), startNode(key)]);
    const old = await connect(there, userId);
    const witness = await connect(there, userId + 5_000_000);
    const phone = await connect(here, userId);
    const thread = `dm:thread:9:user:${userId}`;
    await old.socket.join([A, thread]);
    await witness.socket.join(A);
    await phone.socket.join(B);

    const seats = new SeatRepository(redis);
    const userRooms = new UserRoomRepository(redis, logger);
    const userSockets = new UserSocketRepository(redis, logger);
    await seats.takeSeat(A, String(userId), 3, 15);
    await userSockets.registerSocket(userId, old.socket.id);
    await userSockets.registerSocket(userId, phone.socket.id);
    await userRooms.setUserRoom(userId, B);
    const clientManager = new ClientManager();
    clientManager.addClient(phone.socket);
    clientManager.setClientRoom(phone.socket.id, B);

    await leaveOtherRooms(phone.socket, B, {
      io: here.io,
      redis,
      clientManager,
      seatRepository: seats,
      userRoomRepository: userRooms,
      userSocketRepository: userSockets,
      statusCoalescer: { submit: vi.fn() },
      roomManager: {
        state: new RoomStateRepository(redis),
        getRoom: () => undefined,
        livestreamHostOf: () => null,
      },
      cascadeRelay: null,
    } as unknown as AppContext);

    await vi.waitFor(() => {
      expect(old.received).toEqual([
        ["seat:cleared", { seatIndex: 3, userId }],
        ["room:closed", { roomId: A, reason: "joined_another_room", timestamp: expect.any(Number) }],
      ]);
      expect(witness.received).toEqual([
        ["seat:cleared", { seatIndex: 3, userId }],
        ["room:userLeft", { userId }],
      ]);
    });
    expect([...old.socket.rooms]).toEqual([old.socket.id, thread]);
    expect(old.client.connected).toBe(true);
    expect(await seats.readSeatHeld(A, String(userId))).toBe("none");
    expect(await userRooms.getUserRoom(userId)).toBe(B);
    expect(phone.received).toEqual([]);
  });
});
