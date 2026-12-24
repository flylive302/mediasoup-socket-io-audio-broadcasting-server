import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Server } from "socket.io";
import { io as ioClient, type Socket as ClientSocket } from "socket.io-client";
import { Encoder, PacketType } from "socket.io-parser";
import { UserSchema } from "@src/auth/types.js";
import {
  createWorld,
  restoreLivestreamFlags,
  setLivestreamFlag,
  startWorkers,
  stopWorkers,
  type World,
} from "./harness.js";

const SOCKET_LIMIT = 16_384;
const LIVE_ROOM = "1234567";
const AUDIO_ROOM = "7654321";

let world: World;
let payload: Record<string, unknown>;
let emptyLivestreamJoinAck: Record<string, unknown>;
let httpServer: HttpServer;
let ioServer: Server;
const clients: ClientSocket[] = [];

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
const report = (name: string, size: number) =>
  console.log(`SIZE ${name} ${size}`);

function wirePacketBytes(data: unknown[]): number {
  const encoded = new Encoder().encode({
    type: PacketType.EVENT,
    nsp: "/",
    id: 1,
    data,
  });
  return encoded.reduce(
    (sum, part) =>
      sum + (typeof part === "string" ? Buffer.byteLength(part, "utf8") : part.byteLength),
    0,
  );
}

beforeAll(async () => {
  await startWorkers();
  setLivestreamFlag(true);
  world = createWorld();
  const live = await world.buildCluster(LIVE_ROOM, "livestream");
  const audio = await world.buildCluster(AUDIO_ROOM, "audio");

  payload = {
    roomId: LIVE_ROOM,
    transportId: randomUUID(),
    producerId: randomUUID(),
    rtpCapabilities: live.router!.rtpCapabilities,
  };

  const liveCaps = live.router!.rtpCapabilities;
  report("video:consume-wire-packet", wirePacketBytes(["video:consume", payload]));
  report("video:consume-payload", bytes(payload));
  report("router-caps-livestream", bytes(liveCaps));
  report("router-caps-audio-room", bytes(audio.router!.rtpCapabilities));
  // Empty-room floor: participants add bytes per member on top of this.
  emptyLivestreamJoinAck = {
    success: true,
    rtpCapabilities: liveCaps,
    participants: [],
    seats: [],
    lockedSeats: [],
    existingProducers: [],
    musicPlayer: null,
    activeAppSlides: [],
    luckyNumberEnabled: false,
    luckyNumber: null,
    videoPlayerEnabled: false,
    videoPlayer: null,
    kind: "livestream",
    viewerCount: 0,
    host: { userId: "42", audioProducerId: null, videoProducerId: null },
  };
  report("room:join-ack-livestream-empty", bytes(emptyLivestreamJoinAck));

  httpServer = createServer();
  ioServer = new Server(httpServer, { maxHttpBufferSize: SOCKET_LIMIT });
  ioServer.on("connection", (socket) => {
    socket.on("video:consume", (_p: unknown, ack: (r: unknown) => void) =>
      ack({ ok: true }),
    );
  });
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
});

afterEach(() => {
  restoreLivestreamFlags();
});

afterAll(async () => {
  for (const c of clients) c.close();
  await ioServer?.close();
  if (httpServer?.listening) {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
  await world?.closeAll();
  stopWorkers();
});

async function connect(): Promise<ClientSocket> {
  const { port } = httpServer.address() as AddressInfo;
  const client = ioClient(`http://127.0.0.1:${port}`, {
    transports: ["websocket"],
    reconnection: false,
  });
  clients.push(client);
  await new Promise<void>((resolve, reject) => {
    client.once("connect", () => resolve());
    client.once("connect_error", reject);
  });
  return client;
}

describe("room:join ack size against the 16 KB socket limit", () => {
  it("keeps an empty Livestream Room's join ack under the limit", () => {
    expect(bytes(emptyLivestreamJoinAck)).toBeLessThan(SOCKET_LIMIT);
  });
});

describe("livestream:viewers ack size at 300 Viewers", () => {
  const HOST_ID = 1_000_042;
  const NAMES = ["Ayesha Khan", "محمد علي", "Muhammad Bilal Hussain", "✨ Zara Queen ✨", "राहुल शर्मा", "Ali"];
  const SIGNATURES = ["", "Living my best life 🌸", "الحمد لله على كل حال", "DM for collab | Lahore"];
  const cdn = (folder: string) =>
    `https://ik.imagekit.io/flylive/${folder}/${randomUUID()}_${randomUUID().slice(0, 9)}.webp`;
  // Badge slots are tiered 6/9/12; 6 is the base tier.
  const badgeCount = (i: number) => (i % 5 === 0 ? 6 : i % 3);
  const viewerSocket = (i: number) => ({
    data: {
      user: UserSchema.parse({
        id: 1_200_000 + i * 37,
        name: NAMES[i % NAMES.length],
        signature: SIGNATURES[i % SIGNATURES.length],
        avatar: cdn("avatars"),
        frame_id: 100 + i,
        chat_bubble_id: 200 + i,
        entry_animation_id: 300 + i,
        data_card_id: 400 + i,
        mice_wave_id: 500 + i,
        slides_id: 600 + i,
        gender: 1 + (i % 2),
        country: "PK",
        wealth_xp: String(125_000 + i * 991),
        charm_xp: String(48_000 + i * 373),
        vip_level: i % 8,
        date_of_birth: "1999-04-02",
        equipped_badges: Array.from({ length: badgeCount(i) }, (_, slot) => ({
          slot_position: slot + 1,
          badge_id: 1_000 + slot,
          image_url: cdn("badges"),
        })),
        email: `viewer${i}@example.com`,
        phone: "+923001234567",
        coins: "125000",
      }),
    },
  });

  it("measures one page and the whole walk", async () => {
    const sockets = Array.from({ length: 300 }, (_, i) => viewerSocket(i));
    const fetchSockets = async () => sockets;
    Object.assign(world.ctx, { io: { in: () => ({ fetchSockets, local: { fetchSockets } }) } });
    world.setHost(LIVE_ROOM, HOST_ID);
    const host = world.addSocket({ userId: HOST_ID, rooms: [LIVE_ROOM] });

    const pages: number[] = [];
    let rows = 0;
    let cursor: string | null | undefined;
    do {
      const ack = (await host.call("livestream:viewers", {
        roomId: LIVE_ROOM,
        ...(cursor && { cursor }),
      })) as unknown as { success: boolean; viewers: unknown[]; nextCursor: string | null };
      expect(ack.success).toBe(true);
      pages.push(bytes(ack));
      rows += ack.viewers.length;
      cursor = ack.nextCursor;
    } while (cursor !== null);

    report("livestream:viewers-ack-page-30", pages[0]!);
    report("livestream:viewers-ack-all-pages-300", pages.reduce((sum, size) => sum + size, 0));
    expect(pages).toHaveLength(10);
    expect(rows).toBe(300);
  });
});

describe("video:consume payload size against the 16 KB socket limit", () => {
  it("encodes to a wire packet under maxHttpBufferSize", () => {
    expect(wirePacketBytes(["video:consume", payload])).toBeLessThan(
      SOCKET_LIMIT,
    );
  });

  it("round-trips through a real Socket.IO server without a disconnect", async () => {
    const client = await connect();

    const ack = await client.emitWithAck("video:consume", payload);

    expect(ack).toEqual({ ok: true });
    expect(client.connected).toBe(true);
  });

  it("closes the connection when a payload exceeds the limit (control)", async () => {
    const client = await connect();
    const closed = new Promise<void>((resolve) =>
      client.once("disconnect", () => resolve()),
    );

    client.emit("video:consume", { ...payload, pad: "x".repeat(SOCKET_LIMIT) });
    await closed;

    expect(client.connected).toBe(false);
  });
});
