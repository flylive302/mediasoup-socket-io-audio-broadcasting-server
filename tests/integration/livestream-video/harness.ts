import { vi, type Mock } from "vitest";
import * as mediasoup from "mediasoup";
import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";
import type { Logger } from "@src/infrastructure/logger.js";
import type { WorkerManager } from "@src/infrastructure/worker.manager.js";
import { config } from "@src/config/index.js";
import { mediasoupConfig } from "@src/config/mediasoup.js";
import { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import { selectRoomMediaProfile } from "@src/domains/media/room-media-profile.js";
import { clearRoomOwner } from "@src/domains/seat/seat.owner.js";
import type { GoLiveVerdict, RoomKind } from "@src/integrations/laravelClient.js";
import { mediaHandler } from "@src/domains/media/media.handler.js";
import { livestreamVideoHandler } from "@src/domains/livestream-video/index.js";

export interface Ack {
  success: boolean;
  error?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data?: any;
}

export interface RecordedEvent {
  event: string;
  data: unknown;
  via: "emit" | "to" | "local.to" | "nsp.to";
  room?: string | undefined;
}

export interface FakeClient {
  userId: number;
  transports: Map<string, string>;
  producers: Map<string, string>;
  isSpeaker: boolean;
}

export interface FakeSocket {
  socket: Socket;
  client: FakeClient;
  events: RecordedEvent[];
  call(event: string, payload: unknown): Promise<Ack>;
}

// ─── Workers ────────────────────────────────────────────────────────

let workers: mediasoup.types.Worker[] = [];

export async function startWorkers(): Promise<mediasoup.types.Worker[]> {
  workers = [];
  for (let i = 0; i < 2; i++) {
    workers.push(
      await mediasoup.createWorker({
        logLevel: "warn",
        rtcMinPort: 40000,
        rtcMaxPort: 40999,
      }),
    );
  }
  return workers;
}

export function stopWorkers(): void {
  for (const w of workers) w.close();
  workers = [];
}

export function getWorkers(): mediasoup.types.Worker[] {
  return workers;
}

function workerManagerStub(): WorkerManager {
  return {
    getLeastLoadedWorker: (excludePid?: number) =>
      workers.find((w) => w.pid !== excludePid) ?? workers[0],
    getWebRtcServer: () => null,
    incrementRouterCount: () => {},
    decrementRouterCount: () => {},
  } as unknown as WorkerManager;
}

function stubLogger(): Logger {
  const fn = vi.fn();
  const target: Record<string, unknown> = {};
  const proxy: unknown = new Proxy(target, {
    get: (_t, prop) => (prop === "child" ? () => proxy : fn),
  });
  return proxy as Logger;
}

// ─── Config flags and listen address ────────────────────────────────

type MutableFlags = { LIVESTREAM_VIDEO_ENABLED: boolean };

const originalEnabled = config.LIVESTREAM_VIDEO_ENABLED;

export function setLivestreamFlag(enabled: boolean): void {
  (config as unknown as MutableFlags).LIVESTREAM_VIDEO_ENABLED = enabled;
}

export function restoreLivestreamFlags(): void {
  (config as unknown as MutableFlags).LIVESTREAM_VIDEO_ENABLED = originalEnabled;
}

// listenInfos were frozen from config at import with listen 0.0.0.0 and no
// announced address, which mediasoup rejects; give them a loopback one.
for (const info of mediasoupConfig.webRtcTransport.listenInfos ?? []) {
  if (!info.announcedAddress) info.announcedAddress = "127.0.0.1";
}

// ─── Fixtures ───────────────────────────────────────────────────────

const rtcpFeedback = [
  { type: "nack" },
  { type: "nack", parameter: "pli" },
  { type: "ccm", parameter: "fir" },
  { type: "goog-remb" },
  { type: "transport-cc" },
];

const vp8Codecs = [
  {
    mimeType: "video/VP8",
    payloadType: 96,
    clockRate: 90000,
    rtcpFeedback,
  },
  {
    mimeType: "video/rtx",
    payloadType: 97,
    clockRate: 90000,
    parameters: { apt: 96 },
  },
];

const midExt = { uri: "urn:ietf:params:rtp-hdrext:sdes:mid", id: 4 };
const absSendTimeExt = {
  uri: "http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time",
  id: 2,
};

export function vp8RtpParameters(): mediasoup.types.RtpParameters {
  return {
    mid: "0",
    codecs: vp8Codecs,
    headerExtensions: [midExt, absSendTimeExt],
    encodings: [{ ssrc: 11111111, rtx: { ssrc: 22222222 } }],
    rtcp: { cname: "spike", reducedSize: true },
  } as unknown as mediasoup.types.RtpParameters;
}

export function vp8SimulcastRtpParameters(): mediasoup.types.RtpParameters {
  const maxBitrates = [150000, 500000, 1200000];
  const scales = [4, 2, 1];
  return {
    mid: "0",
    codecs: vp8Codecs,
    headerExtensions: [
      midExt,
      absSendTimeExt,
      { uri: "urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id", id: 10 },
    ],
    encodings: [0, 1, 2].map((i) => ({
      rid: `r${i}`,
      ssrc: 11111111 + i * 100,
      rtx: { ssrc: 22222222 + i * 100 },
      scalabilityMode: "L1T3",
      maxBitrate: maxBitrates[i],
      scaleResolutionDownBy: scales[i],
    })),
    rtcp: { cname: "spike", reducedSize: true },
  } as unknown as mediasoup.types.RtpParameters;
}

// The Go Live shape (ADR 0072): 270×480 + 540×960, lowest layer first.
export function vp8TwoLayerRtpParameters(): mediasoup.types.RtpParameters {
  const params = vp8SimulcastRtpParameters();
  params.encodings = params.encodings!.slice(1).map((e, i) => ({
    ...e,
    rid: `r${i}`,
  }));
  return params;
}

export function opusRtpParameters(): mediasoup.types.RtpParameters {
  return {
    mid: "1",
    codecs: [
      {
        mimeType: "audio/opus",
        payloadType: 100,
        clockRate: 48000,
        channels: 2,
        parameters: { useinbandfec: 1, minptime: 10 },
      },
    ],
    headerExtensions: [midExt],
    encodings: [{ ssrc: 33333333 }],
    rtcp: { cname: "spike-audio", reducedSize: true },
  } as unknown as mediasoup.types.RtpParameters;
}

// ─── World: clusters, fake sockets, context ─────────────────────────

type RoomData = { owner_id: number; max_seats: number | null; kind: RoomKind };
type GetRoomData = (roomId: string) => Promise<RoomData>;
type GetGoLiveVerdict = (
  roomId: string,
  userId: string,
  timeoutMs?: number,
) => Promise<GoLiveVerdict>;
type GetUserSeat = (roomId: string, userId: string) => Promise<number | null>;
type IsAllowed = (key: string, limit: number, windowSeconds: number) => Promise<boolean>;

export interface World {
  ctx: AppContext;
  clusters: Map<string, RoomMediaCluster>;
  laravel: {
    getRoomData: Mock<GetRoomData>;
    getGoLiveVerdict: Mock<GetGoLiveVerdict>;
  };
  seatRepository: { getUserSeat: Mock<GetUserSeat> };
  /** Allows every request unless a test says otherwise. */
  rateLimiter: { isAllowed: Mock<IsAllowed> };
  buildCluster(roomId: string, kind: RoomKind): Promise<RoomMediaCluster>;
  /** An Error makes the owner lookup reject (Laravel down). */
  setOwner(roomId: string, owner: number | Error): void;
  setSeat(roomId: string, userId: number, seatIndex: number | null): void;
  /** Owner of the Room and seated on Seat 0. */
  setHost(roomId: string, userId: number): void;
  /** An Error makes the lookup reject. Default: allowed. */
  setGoLiveVerdict(verdict: GoLiveVerdict | Error): void;
  addSocket(opts: {
    userId: number;
    rooms?: string[];
    preseedProducers?: boolean;
    /** Set it for a second socket of the same user. */
    socketId?: string;
  }): FakeSocket;
  setCascadeCoordinator(coordinator: { isEdgeRoom: () => boolean } | null): void;
  closeAll(): Promise<void>;
}

export function createWorld(): World {
  const clusters = new Map<string, RoomMediaCluster>();
  const clients = new Map<string, FakeClient>();
  const ctxState: { cascadeCoordinator: unknown } = { cascadeCoordinator: null };
  const owners = new Map<string, number | Error>();
  const seats = new Map<string, number | null>();
  // Rooms whose owner may sit in seat.owner's module-level cache.
  const touchedRooms = new Set<string>();
  let verdict: GoLiveVerdict | Error = { allowed: true, code: null };

  const laravel: World["laravel"] = {
    getRoomData: vi.fn<GetRoomData>(async (roomId) => {
      touchedRooms.add(roomId);
      const owner = owners.get(roomId);
      if (owner === undefined) throw new Error(`harness: no owner set for ${roomId}`);
      if (owner instanceof Error) throw owner;
      return {
        owner_id: owner,
        max_seats: null,
        kind: clusters.get(roomId)?.kind ?? "audio",
      };
    }),
    getGoLiveVerdict: vi.fn<GetGoLiveVerdict>(async () => {
      if (verdict instanceof Error) throw verdict;
      return verdict;
    }),
  };
  const seatRepository: World["seatRepository"] = {
    getUserSeat: vi.fn<GetUserSeat>(
      async (roomId, userId) => seats.get(`${roomId}:${userId}`) ?? null,
    ),
  };

  const rateLimiter: World["rateLimiter"] = {
    isAllowed: vi.fn<IsAllowed>(async () => true),
  };

  const setOwner = (roomId: string, owner: number | Error) => {
    owners.set(roomId, owner);
    touchedRooms.add(roomId);
    clearRoomOwner(roomId);
  };
  const setSeat = (roomId: string, userId: number, seatIndex: number | null) => {
    seats.set(`${roomId}:${userId}`, seatIndex);
  };

  const ctx = {
    laravelClient: laravel,
    seatRepository,
    rateLimiter,
    roomManager: { getRoom: (id: string) => clusters.get(id) },
    clientManager: { getClient: (socketId: string) => clients.get(socketId) },
    get cascadeCoordinator() {
      return ctxState.cascadeCoordinator;
    },
    cascadeRelay: null,
    broadcastController: {
      onSpeakerChange() {},
      isBroadcasting: () => false,
    },
  } as unknown as AppContext;

  return {
    ctx,
    clusters,
    laravel,
    seatRepository,
    rateLimiter,
    // Same construction as RoomManager.doCreateRoom, flag read at this call.
    async buildCluster(roomId, kind) {
      const cluster = new RoomMediaCluster(
        workerManagerStub(),
        stubLogger(),
        selectRoomMediaProfile(kind),
      );
      await cluster.initialize();
      clusters.set(roomId, cluster);
      return cluster;
    },
    addSocket({ userId, rooms = [], preseedProducers = false, socketId }) {
      const id = socketId ?? `socket-${userId}`;
      const events: RecordedEvent[] = [];
      const listeners = new Map<string, (...args: unknown[]) => unknown>();
      const recorder = (via: RecordedEvent["via"], room?: string) => ({
        emit: (event: string, data: unknown) => {
          events.push({ event, data, via, room });
        },
      });
      const socket = {
        id,
        data: { user: { id: userId } },
        rooms: new Set([id, ...rooms]),
        on: (event: string, fn: (...args: unknown[]) => unknown) => {
          listeners.set(event, fn);
        },
        local: { to: (room: string) => recorder("local.to", room) },
        to: (room: string) => recorder("to", room),
        nsp: { to: (room: string) => recorder("nsp.to", room) },
        emit: (event: string, data: unknown) => {
          events.push({ event, data, via: "emit" });
        },
      } as unknown as Socket;

      const client: FakeClient = {
        userId,
        transports: new Map(),
        producers: preseedProducers
          ? new Map([["mic", "preseeded-mic-producer"]])
          : new Map(),
        isSpeaker: false,
      };
      clients.set(id, client);

      mediaHandler(socket, ctx);
      livestreamVideoHandler(socket, ctx);

      return {
        socket,
        client,
        events,
        call: (event, payload) =>
          new Promise<Ack>((resolve, reject) => {
            const fn = listeners.get(event);
            if (!fn) {
              reject(new Error(`no listener registered for ${event}`));
              return;
            }
            void fn(payload, (ack: Ack) => resolve(ack));
          }),
      };
    },
    setOwner,
    setSeat,
    setHost(roomId, userId) {
      setOwner(roomId, userId);
      setSeat(roomId, userId, 0);
    },
    setGoLiveVerdict(next) {
      verdict = next;
    },
    setCascadeCoordinator(coordinator) {
      ctxState.cascadeCoordinator = coordinator;
    },
    async closeAll() {
      for (const cluster of clusters.values()) await cluster.close();
      clusters.clear();
      clients.clear();
      ctxState.cascadeCoordinator = null;
      for (const roomId of touchedRooms) clearRoomOwner(roomId);
      touchedRooms.clear();
      owners.clear();
      seats.clear();
      verdict = { allowed: true, code: null };
    },
  };
}

/** The first distribution router's capabilities (private field, read-only peek). */
export function distributionRouterCaps(
  cluster: RoomMediaCluster,
): mediasoup.types.RtpCapabilities {
  const dists = (
    cluster as unknown as {
      distributionRouters: Array<{
        routerManager: { router: mediasoup.types.Router | null };
      }>;
    }
  ).distributionRouters;
  const router = dists[0]?.routerManager.router;
  if (!router) throw new Error("no distribution router yet");
  return router.rtpCapabilities;
}

export function codecMimeTypes(caps: mediasoup.types.RtpCapabilities): string[] {
  return (caps.codecs ?? []).map((c) => c.mimeType);
}
