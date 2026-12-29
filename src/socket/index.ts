import type { Server } from "socket.io";
import type { Redis } from "ioredis";
import { logger } from "@src/infrastructure/logger.js";
import type { CascadeRelay } from "@src/domains/cascade/cascade-relay.js";
import { authMiddleware } from "@src/auth/middleware.js";
import { registerXpSourceClient } from "@src/shared/user-xp.js";
import { WorkerManager } from "@src/infrastructure/worker.manager.js";
import { RoomManager } from "@src/domains/room/roomManager.js";
import { ClientManager } from "@src/client/clientManager.js";


import { GiftHandler } from "@src/domains/gift/giftHandler.js";
import { initBalanceSync } from "@src/domains/gift/balanceSync.js";
import { LaravelClient } from "@src/integrations/laravelClient.js";
import { registerDrainRepinClient, registerLiveRoomMover } from "@src/infrastructure/drain.js";
import { LiveRoomMover } from "@src/infrastructure/live-room-move.js";
import { RateLimiter } from "@src/infrastructure/rateLimiter.js";
import { installSocketEventBudget } from "@src/infrastructure/socketEventBudget.js";
import type { AppContext } from "@src/context.js";
import { getServerCapabilities } from "@src/domains/gift/capabilities.js";

import { registerAllDomains } from "@src/domains/index.js";

import { SeatRepository } from "@src/domains/seat/seat.repository.js";

import { AutoCloseService, AutoCloseJob } from "@src/domains/room/auto-close/index.js";
import { PresenceTracker } from "@src/domains/room/presence-tracker.js";
import { StatusCoalescer } from "@src/domains/room/status-coalescer.js";
import { RoomModeService } from "@src/domains/room/mode/room-mode.service.js";
import { createBroadcastController, MixerPortRegistry } from "@src/domains/broadcast/index.js";
import { createLivestreamHls, listenForPrivateChanges } from "@src/domains/livestream-video/hls/index.js";
import { finalizeLeave } from "@src/domains/room/leave-finalizer.js";
import { closeRoomOps } from "@src/domains/room/room-op-queue.js";
import { PresenceService } from "@src/domains/presence/index.js";

import {
  UserSocketRepository,
  UserRoomRepository,
  EventRouter,
} from "@src/integrations/laravel/index.js";
import { metrics } from "@src/infrastructure/metrics.js";

import { getLifecycleHooks, type DisconnectContext } from "@src/shared/lifecycle.js";
import { reactError } from "@src/shared/react-error.js";
import { RollingWindow } from "@src/shared/rollingWindow.js";

// track in-flight disconnect handlers so graceful shutdown can
// await them between io.close() (which fires `disconnect` for every
// socket) and workerManager.shutdown() (which tears down the routers
// those handlers are still touching). Without this the handlers race
// cluster teardown — transports may not close cleanly.

interface ActiveDisconnect {
  /** The Room the socket was in when it closed. */
  roomId: string | undefined;
  /** The Seat and the user's record are settled; the presence count may still be running. */
  left: Promise<void>;
  done: Promise<void>;
}

const activeDisconnects = new Set<ActiveDisconnect>();

export function waitForActiveDisconnects(timeoutMs: number): Promise<void> {
  if (activeDisconnects.size === 0) return Promise.resolve();
  const drained = Promise.allSettled([...activeDisconnects].map(({ done }) => done)).then(() => {});
  const timed = new Promise<void>((resolve) => {
    const t = setTimeout(resolve, timeoutMs);
    t.unref?.();
  });
  return Promise.race([drained, timed]);
}

/** Resolves once every disconnect running now for this Room got as far as `stage`. Uncapped. */
export async function whenDisconnectsReach(
  stage: "left" | "done",
  roomId: string,
): Promise<void> {
  await Promise.all(
    [...activeDisconnects].flatMap((d) => (d.roomId === roomId ? [d[stage]] : [])),
  );
}

export async function initializeSocket(
  io: Server,
  redis: Redis,
  // Cache-store client (aws-platform-build/21): rate limits, presence and
  // socket mappings may evict freely. Defaults to the durable client so a
  // single-store deployment behaves exactly as before.
  redisCache: Redis = redis,
): Promise<AppContext> {
  const workerManager = new WorkerManager(logger);
  await workerManager.initialize();

  const clientManager = new ClientManager();

  // Note: LaravelClient is instantiated inside managers/handlers as needed,
  // or we can instantiate one singleton here.
  const laravelClient = new LaravelClient(logger);

  // under affinity, drain re-pins this instance's rooms
  // away via Laravel. Registered here (the composition root) so drain.ts
  // never constructs its own client.
  registerDrainRepinClient(laravelClient);
  // XP freshness: auth middleware warms a cold `user:{id}:xp` key from
  // Laravel so reconnects never fall back to the stale JWT snapshot.
  registerXpSourceClient(laravelClient);

  // realtime-02: coalesce Room status churn → ≤1 update/Room/window to Laravel.
  const statusCoalescer = new StatusCoalescer(laravelClient, logger);
  statusCoalescer.start();

  const seatRepository = new SeatRepository(redis);

  const roomManager = new RoomManager(workerManager, redis, io, laravelClient, statusCoalescer, seatRepository);
  // ledger wiring (durable Redis — the one
  // holding gifts:pending). Inert while GIFT_BALANCE_AUTHORITY=off.
  initBalanceSync(redis, laravelClient, logger);
  // gift-backlog-and-lag 03: constructed early (moved ahead of its former
  // spot below, near the events-system block) so GiftBuffer can resolve a
  // lucky entry's sender_id → socket ids for the inline delivery path.
  const userSocketRepository = new UserSocketRepository(redisCache, logger);
  const giftHandler = new GiftHandler(redis, io, laravelClient, userSocketRepository);
  const rateLimiter = new RateLimiter(redisCache);

  // realtime-01: presence is the authoritative source of "who is in a Room".
  // Built from roomManager.state so it can heal the advisory integer + TTL.
  const presenceTracker = new PresenceTracker(io, roomManager.state);
  roomManager.setPresenceTracker(presenceTracker);

  // realtime-08: the interactive↔broadcast flip is evaluated on the same
  // ownership heartbeat that reconciles presence (no second poll loop).
  const roomModeService = new RoomModeService(roomManager.state, io, logger);
  roomManager.setRoomModeService(roomModeService);

  // broadcast HLS publish tier. When a Room flips to broadcast mode
  // the controller mixes seated speakers into one HLS stream → R2 → CDN. No-op
  // unless BROADCAST_HLS_ENABLED. Wired as the mode-transition REACT hook.
  const packagerPorts = new MixerPortRegistry();
  const broadcastController = createBroadcastController(roomManager, packagerPorts);
  roomModeService.setTransitionHook((roomId, transition) =>
    broadcastController.onModeTransition(roomId, transition),
  );
  roomManager.setBroadcastClosedHook((roomId) =>
    broadcastController.onRoomClosed(roomId),
  );

  const livestreamHls = createLivestreamHls(io, roomManager, packagerPorts);
  roomManager.setLivestreamHls(livestreamHls);
  listenForPrivateChanges(io, roomManager);
  // The one place every way out of a Room passes: leave, disconnect, kick and close.
  io.sockets.adapter.on("leave-room", (roomId: string, socketId: string) =>
    livestreamHls.removeViewer(roomId, socketId),
  );

  registerLiveRoomMover(
    new LiveRoomMover({
      logger,
      laravel: laravelClient,
      rooms: roomManager,
      status: statusCoalescer,
      socketsInRoom: (roomId) =>
        clientManager
          .getClientsInRoom(roomId)
          .flatMap(({ socketId }) => io.sockets.sockets.get(socketId) ?? []),
      whenDisconnectsReach,
      whenBroadcastIdle: async (roomId) => {
        await Promise.all([broadcastController.whenIdle(roomId), livestreamHls.whenIdle(roomId)]);
      },
      // Not the presence tracker: it answers 0 when the fleet read fails.
      countPresent: async (roomId) => (await io.in(roomId).fetchSockets()).length,
      ownerOf: async (roomId) => {
        if (!appContext.roomRegistry) throw new Error("No Room registry — the owner is unknown");
        return appContext.roomRegistry.getOwner(roomId);
      },
    }),
  );

  // DM presence (connection-count, per-user, TTL'd).
  // Started here (sweep timer) and stopped in the graceful-shutdown sequence
  // (src/index.ts), mirroring autoCloseJob/statusCoalescer.
  const presenceService = new PresenceService(redisCache, io, clientManager);
  presenceService.start();

  // Initialize auto-close system (presence-gated, not integer-gated).
  // aws-production/19: local room registry wired so the sweep scopes to
  // owned rooms when AFFINITY_ENABLED (fleet SCAN survives as the paced
  // orphan safety net only).
  const autoCloseService = new AutoCloseService(
    redis,
    presenceTracker,
    undefined,
    () => roomManager.listRoomIds(),
  );
  const autoCloseJob = new AutoCloseJob(
    autoCloseService,
    async (roomId: string, reason: string) => {
      await roomManager.closeRoom(roomId, reason);
    },
  );
  autoCloseJob.start();

  // Initialize events system (Laravel pub/sub). userSocketRepository was
  // constructed earlier, above GiftHandler — see gift-backlog-and-lag 03.
  const userRoomRepository = new UserRoomRepository(redisCache, logger);
  const eventRouter = new EventRouter(
    io,
    userSocketRepository,
    clientManager,
    logger,
    redis,
    roomManager.state,
    // only tear down when THIS instance hosts the room's
    // cluster — a non-hosting instance no-ops so closeRoom's unsafe orphan-reap
    // branch is never reached from an admin force-close.
    (roomId, reason) =>
      roomManager.getRoom(roomId)
        ? roomManager.closeRoom(roomId, reason)
        : Promise.resolve(),
    // shrink-eviction path (producer close + seat:cleared/seat:evicted).
    roomManager,
    // room-blocks/02 (ADR 0017): ejection machinery deps for the unified kick
    // path — driven by the room.member_removed fanout instead of room:kick.
    seatRepository,
    statusCoalescer,
    userRoomRepository,
  );



  io.use(authMiddleware);

  const appContext: AppContext = {
    io,
    redis,
    redisCache,
    workerManager,
    roomManager,
    clientManager,
    rateLimiter,
    giftHandler,
    laravelClient,
    statusCoalescer,
    autoCloseService,
    autoCloseJob,
    presenceTracker,
    roomModeService,
    broadcastController,
    livestreamHls,
    seatRepository,
    userSocketRepository,
    userRoomRepository,
    presenceService,

    eventRouter,
    cascadeCoordinator: null, // Wired in server.ts after bootstrap
    cascadeRelay: null,       // Wired in server.ts after bootstrap
    roomRegistry: null,       // Wired in server.ts after bootstrap
  };

  io.on("connection", (socket) => {
    const userId = socket.data.user?.id;
    // the handshake-adopted (or minted) correlation id — logged explicitly
    // here because this line runs outside any createHandler
    // invocation, so the logger's correlation mixin has no ambient context to draw on yet.
    const correlationId = socket.data.correlationId;

    logger.info({ socketId: socket.id, userId, correlationId }, "Socket connected");

    // gift-authority-tick-fanout 14: capability handshake — `giftBatch` is
    // the only capability this ticket owns; `ackBalance` belongs to a
    // different ticket in the same epic and is not advertised here.
    socket.emit("server:capabilities", getServerCapabilities());

    // global per-socket event budget, ahead of every
    // socket.on(eventName, ...) listener (including the five existing
    // per-handler Redis rate limits, which are unaffected).
    installSocketEventBudget(socket);

    // burst-intensity rolling windows, read at
    // disconnect as giftsLast60s / inboundMsgsPerSec (see AuthSocketData).
    socket.data.giftActivityWindow = new RollingWindow(60);
    socket.data.inboundActivityWindow = new RollingWindow(10);

    // onAnyOutgoing fires for every server→this-socket emit, including room
    // broadcasts — the only vantage point that captures gift deliveries this
    // socket did not itself send. REACT: pure counting, never throws.
    socket.onAnyOutgoing((event: string) => {
      const now = Date.now();
      socket.data.inboundActivityWindow?.record(now);
      if (event.startsWith("gift:") && event !== "gift:error") {
        socket.data.giftActivityWindow?.record(now);
      }
    });

    // Register Client in ClientManager (local instance tracking)
    clientManager.addClient(socket);

    // live connection gauge — drives CW ActiveConnections + ASG scaling
    metrics.socketConnections.inc();

    // Register socket with retry (Redis-backed for cross-instance)
    if (userId) {
      registerWithRetry(userSocketRepository, userId, socket.id, logger);
    }

    // presence INCR (0→1 emits online). Fire-and-forget
    // (REACT) — a presence hiccup must never block the connection.
    if (userId) {
      void presenceService.onConnect(userId);
    }



    registerAllDomains(socket, appContext);

    // GiftHandler manages a GiftBuffer with start/stop lifecycle (setInterval timer).
    // Unlike stateless domain handlers in registerAllDomains(), it requires constructor
    // injection of Redis/IO/LaravelClient and its stop() must be called during shutdown.
    giftHandler.handle(socket, appContext);

    socket.on("disconnect", (reason) => {
      // register the in-flight handler so shutdown can await it.
      // msab-crash-drain 02: the .catch is load-bearing — `.finally()` passes
      // rejections through, so without it every failed disconnect teardown
      // (e.g. fetchSockets timing out while a fleet peer is mid-roll) became an
      // unhandledRejection; ≥5 in 30s trips index.ts's circuit breaker and
      // KILLED the surviving instance during rolls (observed in prod
      // 2026-07-21, 16:55 bom-01 and 18:12 bom-02).
      const roomId = clientManager.getClient(socket.id)?.roomId;
      const left = Promise.withResolvers<void>();
      const done = handleDisconnect(socket, reason, {
        io,
        redis,
        clientManager,
        userSocketRepository,
        roomManager,
        logger,
        cascadeRelay: appContext.cascadeRelay,
        appContext,
        presenceService,
        onLeft: left.resolve,
      }).catch((err) =>
        reactError(err, { socketId: socket.id, reason }, "Disconnect teardown failed", {
          level: "error",
          logger,
        }),
      );
      const active: ActiveDisconnect = { roomId, left: left.promise, done };
      activeDisconnects.add(active);
      void done.finally(() => {
        left.resolve();
        activeDisconnects.delete(active);
      });
    });
  });

  return appContext;
}

export interface DisconnectDeps {
  io: Server;
  redis: Redis;
  clientManager: ClientManager;
  userSocketRepository: UserSocketRepository;
  roomManager: RoomManager;
  logger: typeof logger;
  cascadeRelay: CascadeRelay | null;
  appContext: AppContext;
  presenceService: PresenceService;
  /** See FinalizeLeaveOptions. */
  onLeft?: () => void;
}

export async function handleDisconnect(
  socket: Parameters<Parameters<Server["on"]>[1]>[0],
  reason: string,
  deps: DisconnectDeps,
): Promise<void> {
  const { clientManager, userSocketRepository, logger: log, appContext, presenceService } = deps;

  // giftSendCount: lets a "ping timeout" be tied to a gift combo in CloudWatch.
  // giftsLast60s/inboundMsgsPerSec add a
  // RATE alongside that cumulative counter, so a burst that ended minutes
  // before a delayed ping-timeout disconnect doesn't look like a live storm.
  const now = Date.now();
  const giftsLast60s = socket.data.giftActivityWindow?.countLast(60_000, now) ?? 0;
  const inboundMsgsPerSec = Number(
    ((socket.data.inboundActivityWindow?.countLast(10_000, now) ?? 0) / 10).toFixed(2),
  );
  log.info(
    {
      socketId: socket.id,
      reason,
      giftSendCount: socket.data.giftSendCount ?? 0,
      giftsLast60s,
      inboundMsgsPerSec,
    },
    "Socket disconnected",
  );

  const client = clientManager.getClient(socket.id);

  // presence DECR (<=0 emits offline). Fire-and-forget
  // (REACT). Must run for every disconnected socket regardless of room state.
  if (client?.userId) {
    void presenceService.onDisconnect(client.userId);
  }
  // A join still running on this socket would otherwise write its Room after the
  // teardown below, with no disconnect left to undo it.
  await closeRoomOps(socket);
  // Capture the room BEFORE finalizeLeave (which clears client.roomId) so the
  // lifecycle-hook context below still carries it.
  const disconnectRoomId = client?.roomId ?? null;

  if (client?.roomId) {
    const roomId = client.roomId;

    // realtime-01: a dead socket is a full leave. Run the ONE symmetric teardown
    // (transports, seat, client/user room, activity, seat:cleared + room:userLeft,
    // presence-authoritative count → Laravel is_live/participant_count). This is
    // the path that previously skipped the Laravel update entirely
    // (disconnect is the dominant mobile leave, so Rooms showed phantom-live).
    // realtime-22: a SEATED user is the one exception — finalizeLeave holds their
    // slot (marks disconnectedAt, suppresses seat:cleared + room:userLeft) through
    // SEAT_RETENTION_GRACE_MS so a genuine death that recovers within the window
    // re-claims the same seat on rejoin. Presence/count still reconcile (the socket
    // IS gone). The ownership heartbeat sweeps the seat if the window expires.
    await finalizeLeave(socket, appContext, roomId, { viaDisconnect: true, onLeft: deps.onLeft });

    // Disconnect-only: also drop the cross-instance socket registration.
    await userSocketRepository
      .unregisterSocket(client.userId, socket.id)
      .catch((err) =>
        reactError(err, { socketId: socket.id }, "unregisterSocket on disconnect failed", { level: "error", logger: log }),
      );
  } else if (client?.userId) {
    // `user:{id}:room` is not ours to clear: with no Room here, it names the Room of
    // another connection of this user.
    await userSocketRepository.unregisterSocket(client.userId, socket.id);
  }

  const lifecycleHooks = getLifecycleHooks();
  if (lifecycleHooks.length > 0 && client?.userId) {
    const disconnectCtx: DisconnectContext = {
      socket,
      userId: client.userId,
      // finalizeLeave clears client.roomId — use the value captured up-front.
      roomId: disconnectRoomId,
      reason,
    };

    const hookResults = await Promise.allSettled(
      lifecycleHooks.map((hook) => hook.onDisconnect(disconnectCtx, appContext)),
    );

    hookResults.forEach((result, i) => {
      if (result.status === "rejected") {
        log.error(
          { err: result.reason, hook: lifecycleHooks[i]!.name },
          "Lifecycle hook failed during disconnect",
        );
      }
    });
  }

  // F-41: identity-guarded — if a connectionStateRecovery resume re-registered
  // a fresh ClientData under this socket.id while we were draining, `client`
  // (captured at handler entry) no longer matches and the delete is skipped.
  clientManager.removeClient(socket.id, client ?? undefined);

  // pair with the .inc() in the connection handler
  metrics.socketConnections.dec();
}


async function registerWithRetry(
  repo: UserSocketRepository,
  userId: number,
  socketId: string,
  log: typeof logger,
  attempts = 3,
): Promise<void> {
  for (let i = 1; i <= attempts; i++) {
    const success = await repo.registerSocket(userId, socketId);
    if (success) return;
    if (i < attempts) {
      await new Promise((r) => setTimeout(r, 100 * 2 ** (i - 1))); // 100ms, 200ms, 400ms
    }
  }
  log.error({ userId, socketId }, "Failed to register socket after retries");
  metrics.socketRegistrationFailures.inc();
}
