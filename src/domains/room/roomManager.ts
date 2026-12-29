import type { Server as SocketServer } from "socket.io";
import type { Redis } from "ioredis";
import { logger } from "@src/infrastructure/logger.js";
import { reactError } from "@src/shared/react-error.js";
import { recordRedisDegradation } from "@src/shared/redis-degradation.js";
import type { WorkerManager } from "@src/infrastructure/worker.manager.js";
import { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import { selectRoomMediaProfile } from "@src/domains/media/room-media-profile.js";
import type { ClientLegHandle } from "@src/domains/media/routerManager.js";
import { RoomStateRepository } from "./roomState.js";
import { LaravelClient } from "@src/integrations/laravelClient.js";
import { ActiveSpeakerDetector } from "@src/domains/media/activeSpeaker.js";
import type { SeatRepository } from "@src/domains/seat/seat.repository.js";
import {
  clearRoomOwner,
  primeRoomOwner,
} from "@src/domains/seat/seat.owner.js";
import { fetchRoomFacts, type RoomFacts } from "@src/integrations/laravel/room-facts.js";
import { config } from "@src/config/index.js";
import type { CascadeCoordinator } from "@src/domains/cascade/cascade-coordinator.js";
import type { CascadeRelay } from "@src/domains/cascade/cascade-relay.js";
import type { ReleaseResult, RoomRegistry } from "./room-registry.js";
import type { PresenceTracker } from "./presence-tracker.js";
import { endedStatus, type StatusCoalescer } from "./status-coalescer.js";
import type { RoomModeService } from "./mode/room-mode.service.js";
import { metrics } from "@src/infrastructure/metrics.js";
import type { ClientManager } from "@src/client/clientManager.js";
import { evictShrunkSeats } from "./seat-shrink-eviction.js";
import { cancelLuckyNumberRound } from "@src/domains/lucky-number/index.js";
import { clearVideoPlayerForRoom } from "@src/domains/video-player/index.js";
import { LivestreamRooms } from "@src/domains/livestream-video/livestream-rooms.js";
import {
  hostMediaOf,
  LivestreamHostAway,
} from "@src/domains/livestream-video/livestream-host-away.js";
import type { LivestreamHlsController } from "@src/domains/livestream-video/hls/index.js";
import type { LockChange } from "@src/domains/livestream-video/hls/stored-lock.js";
import { retryAsync } from "@src/shared/retry.js";

type ResolvedRoomFacts = Omit<RoomFacts, "ownerId"> & {
  ownerId: string | null;
  lookupStartedAtMs: number | null;
};

// No Laravel answer: serve an Audio Room and leave a stored private flag alone.
const UNKNOWN_ROOM_FACTS: Readonly<ResolvedRoomFacts> = {
  kind: "audio",
  ownerId: null,
  isPrivate: null,
  lookupStartedAtMs: null,
};

interface RoomMovingAway {
  claimReleased: boolean;
  skippedClose: string | null;
}

export class RoomManager {
  private readonly rooms = new Map<string, RoomMediaCluster>();
  private readonly stateRepo: RoomStateRepository;
  private readonly livestreamRooms: LivestreamRooms;
  readonly livestreamHostAway: LivestreamHostAway;

  // Track rooms being created to prevent race conditions
  private readonly creatingRooms = new Map<string, Promise<RoomMediaCluster>>();

  // Cascade services (late-bound after bootstrap)
  private cascadeCoordinator: CascadeCoordinator | null = null;
  private cascadeRelay: CascadeRelay | null = null;
  private roomRegistry: RoomRegistry | null = null;
  // reconciles each owned Room's advisory count + TTL on heartbeat.
  private presenceTracker: PresenceTracker | null = null;
  // evaluates each owned Room's interactive↔broadcast mode on heartbeat.
  private roomModeService: RoomModeService | null = null;
  // tear down a Room's HLS broadcast session when its cluster closes
  // locally. Late-bound callback (not the controller) to avoid an import cycle.
  private broadcastOnRoomClosed: ((roomId: string) => void) | null = null;
  private livestreamHls: LivestreamHlsController | null = null;

  // periodic CAS ownership heartbeat (short TTL is refreshed here so a
  // live-but-idle origin keeps its claim; a crashed origin's claim expires).
  private ownershipHeartbeat: NodeJS.Timeout | null = null;
  private static readonly OWNERSHIP_HEARTBEAT_MS = 30_000;
  private ownershipReleased = false;
  /** Rooms given to another box, or about to be. It outlives the local cluster. */
  private readonly roomsMovingAway = new Map<string, RoomMovingAway>();

  constructor(
    private readonly workerManager: WorkerManager,
    private readonly redis: Redis,
    private readonly io: SocketServer,
    private readonly laravelClient: LaravelClient,
    private readonly statusCoalescer: StatusCoalescer,
    private readonly seatRepository?: SeatRepository,
  ) {
    this.stateRepo = new RoomStateRepository(redis);
    this.livestreamRooms = new LivestreamRooms({
      emit: (roomId, count) =>
        this.io.to(roomId).emit("room:viewerCount", { count }),
      readCount: async (roomId) =>
        (await this.stateRepo.get(roomId))?.participantCount ?? null,
      isEdge: (roomId) => this.cascadeCoordinator?.isEdgeRoom(roomId) ?? false,
    });
    this.livestreamHostAway = new LivestreamHostAway(
      {
        // Local: after a split, the Room can be live on another box while its Host's old
        // connection dies on this one.
        emit: (roomId, event, payload) => {
          this.io.local.to(roomId).emit(event, payload);
          this.livestreamHls?.onHostChanged(roomId);
        },
        hostMedia: (roomId) =>
          hostMediaOf(this.rooms.get(roomId), this.livestreamHostOf(roomId)),
        isEdge: (roomId) => this.cascadeCoordinator?.isEdgeRoom(roomId) ?? false,
        // Past the cache of `isOwner`: a close on a stale answer would wipe the new owner's Room.
        isOwner: async (roomId) =>
          !this.roomRegistry ||
          (await this.roomRegistry.getOwner(roomId)) === config.INSTANCE_ID,
        // A lost start makes the next box take the live for one that has ended.
        saveStart: (roomId, startedAt) =>
          retryAsync(() => this.stateRepo.markLiveStarted(roomId, startedAt)),
        isMovingAway: (roomId) => this.isMovingAway(roomId),
        closeRoom: (roomId, reason) => this.closeRoom(roomId, reason),
      },
      config.LIVESTREAM_AWAY_TIMEOUT_MS,
    );

    this.workerManager.setOnWorkerDied((pid) => this.handleWorkerDeath(pid));
  }

  get state() {
    return this.stateRepo;
  }

  /**
   * expose the late-bound cascade relay so callers outside
   * RoomManager (e.g. EventRouter's ejectMemberOnBlock) can broadcast
   * music-stop cascade-aware without RoomManager threading it through every
   * dependent's constructor.
   */
  getCascadeRelay(): CascadeRelay | null {
    return this.cascadeRelay;
  }

  /**
   * Called from server.ts when CASCADE_ENABLED is true.
   */
  setCascadeServices(
    coordinator: CascadeCoordinator,
    relay: CascadeRelay,
  ): void {
    this.cascadeCoordinator = coordinator;
    this.cascadeRelay = relay;
  }

  /**
   * Late-bind the RoomRegistry so closeRoom can release the CAS ownership key.
   * Always called from server.ts (independent of CASCADE_ENABLED) — single-instance
   * deploys still claim and release ownership for safety.
   */
  setRoomRegistry(registry: RoomRegistry): void {
    this.roomRegistry = registry;
    this.startOwnershipHeartbeat();
  }

  /**
   * Single source of truth for the "only the origin flips mode / runs FFmpeg"
   * rule: the ownership heartbeat gates `roomModeService.evaluate` on this, and
   * the BroadcastPublishController re-checks it before spawning a publisher. When
   * no RoomRegistry is wired (single-instance / pre-bootstrap), every instance is
   * trivially the origin → returns true so behaviour is unchanged.
   */
  async isOwner(roomId: string): Promise<boolean> {
    if (!this.roomRegistry) return true;
    return this.roomRegistry.isOwner(roomId, config.INSTANCE_ID);
  }

  /**
   * late-bind the PresenceTracker so the periodic heartbeat can
   * reconcile each owned Room's advisory participant integer to real socket
   * presence AND refresh its room:state TTL. The reconcile is what fixes both
   * the long-lived-low-churn TTL-expiry leak and the sticky
   * under-count drift (an owned Room that truly emptied gets its
   * integer reset to 0, so the auto-close candidate filter can find it).
   */
  setPresenceTracker(tracker: PresenceTracker): void {
    this.presenceTracker = tracker;
    this.startOwnershipHeartbeat();
  }

  /**
   * late-bind the RoomModeService so the heartbeat can flip each
   * owned Room interactive↔broadcast at the Listener threshold (with hysteresis)
   * using the real presence count it already computed for the reconcile.
   */
  setRoomModeService(service: RoomModeService): void {
    this.roomModeService = service;
    this.startOwnershipHeartbeat();
  }

  /**
   * late-bind the broadcast cleanup hook. Called whenever a Room's
   * local cluster is torn down (close / cross-region eviction) so its FFmpeg HLS
   * publisher stops with it. Idempotent (no-op when the Room isn't publishing).
   */
  setBroadcastClosedHook(hook: (roomId: string) => void): void {
    this.broadcastOnRoomClosed = hook;
  }

  /** Late-bound: it reads the Rooms of this manager. */
  setLivestreamHls(livestreamHls: LivestreamHlsController): void {
    this.livestreamHls = livestreamHls;
  }

  /** The Room was locked or unlocked. EventRouter tells every box; only the one with the Room acts. */
  onRoomPrivateChanged({ roomId, isPrivate, versionMs }: LockChange): void {
    if (this.rooms.get(roomId)?.kind !== "livestream") return;
    this.livestreamHls?.onPrivateChanged(roomId, isPrivate, versionMs);
  }

  /**
   * every ~30s refresh the CAS ownership claim for every room hosted on
   * this instance. `refreshOwnership` is a no-op (Lua-guarded) for any room
   * this instance no longer owns, so iterating all local rooms is safe.
   */
  private startOwnershipHeartbeat(): void {
    if (this.ownershipHeartbeat) return;
    this.ownershipHeartbeat = setInterval(() => {
      if (this.rooms.size === 0) return;
      const registry = this.roomRegistry;
      const tracker = this.presenceTracker;
      const selfId = config.INSTANCE_ID;
      for (const roomId of this.rooms.keys()) {
        // the refresh result is consumed, not
        // discarded. An expired-but-unclaimed key is atomically reclaimed (the
        // common stall outcome — rivals only claim when a client lands on
        // them); a key a rival now holds forces an explicit step-down. Cascade
        // EDGE rooms are excluded from both: "lost" is their steady state and
        // reclaiming would steal the origin's claim.
        const isEdgeRoom = this.cascadeCoordinator?.isEdgeRoom(roomId) ?? false;
        registry
          ?.refreshOwnership(roomId, selfId, { allowReclaim: !isEdgeRoom })
          .then((result) => {
            // A pin-room sent now could land after the re-pin and bring the Room back.
            if (isEdgeRoom || this.isMovingAway(roomId)) return;
            if (result === "reclaimed") {
              metrics.ownershipTransfers.inc({ kind: "reclaimed" });
              // a reclaim is a fresh win — make
              // the durable pin follow the CAS owner.
              this.laravelClient
                .assertRoomPin(roomId)
                .catch((err) =>
                  reactError(err, { roomId }, "Failed to assert room pin"),
                );
            } else if (result === "lost") {
              this.stepDownAsOrigin(roomId);
              return;
            }
            // the `:origin` info key (24h TTL) is written
            // only in the join handler's claim branch, which a room living on
            // its owner never re-enters — while this claim refresh runs
            // forever. Without re-registering here, any room alive >24h loses
            // its origin info and every join landing on the OTHER instance is
            // refused ("cascade edge setup failed"). registerOrigin re-creates
            // an expired key and preserves listenerCount on a live one.
            registry
              ?.registerOrigin(roomId, {
                instanceId: selfId,
                ip: config.PUBLIC_IP,
                port: config.PORT,
                listenerCount: 0,
              })
              .catch((err) =>
                reactError(err, { roomId }, "Origin info refresh failed"),
              );
          })
          .catch((err) =>
            reactError(err, { roomId }, "Ownership heartbeat refresh failed"),
          );
        // heal advisory count + refresh room:state TTL for owned
        // Rooms (Lua is update-if-exists, so a reconcile racing closeRoom's
        // delete() can never resurrect the key).
        tracker
          ?.reconcile(roomId)
          .then(async (present) => {
            // the reconcile awaited fetchSockets — closeRoom may have
            // finished (rooms.delete + forget) while it was in flight. If the Room
            // is gone, a submit here would re-buffer AFTER forget and flush a stale
            // is_live:true on the next window → phantom-live. Bail if it closed.
            if (!this.rooms.has(roomId)) return;
            // flip interactive↔broadcast at the Listener threshold
            // (with hysteresis) using the presence we just computed, and fold the
            // resulting mode into the SAME coalesced status update so Laravel
            // converges idempotently. Only meaningful while live; a 0-presence
            // Room is about to auto-close. evaluate awaited Redis — re-check the
            // Room still exists before submitting.
            // only the CAS origin evaluates/flips mode and drives
            // the broadcast publisher. Edge instances (which hold the Room via
            // the cascade edge cluster) reach here too, but must NOT flip — that
            // is the split-brain mode-flap. The ownership check is contained:
            // false-on-error keeps the gate on the safe (no-flip) side AND never
            // aborts the unconditional presence/TTL submit below.
            // `isOwner` reads the CAS claim from Redis, so
            // this swallow was fully silent — a sustained Redis outage pins every
            // instance to `owns === false`, which quietly stops mode flips AND the
            // expired-seat sweep fleet-wide while every room still looks healthy.
            // The `false`-on-error result is UNCHANGED (it is the safe side); only
            // the silence is fixed.
            const owns =
              present > 0
                ? await this.isOwner(roomId).catch((err: unknown) => {
                    recordRedisDegradation("room-manager", "ownership-check");
                    reactError(
                      err,
                      { roomId },
                      "Ownership check failed — assuming not owner",
                    );
                    return false;
                  })
                : false;
            // on the CAS origin only, release any seat whose reconnect
            // grace has expired (a disconnected speaker who never came back).
            // Owned-room gated so exactly one instance sweeps → no duplicate
            // seat:cleared. Fire-and-forget; a swept-empty room that closeRoom
            // deletes can't be resurrected (the Lua only HDELs existing fields and
            // renews the TTL).
            if (owns) {
              void this.sweepExpiredSeatReservations(roomId).catch((err) =>
                reactError(err, { roomId }, "Seat reservation sweep failed"),
              );
            }
            // gate the broadcast flip on an actual speaker. Without
            // a resumed audio producer there is no HLS stream to serve, so a
            // promote would only hand listeners a master.m3u8 that 404s forever.
            // A Livestream Room has an HLS tier of its own: with no speaker counted it is
            // never promoted into this one, which would mix its sound a second time.
            const speakerCount =
              present > 0 && owns && this.rooms.get(roomId)?.kind !== "livestream"
                ? (this.rooms.get(roomId)?.getResumedAudioProducerCount() ?? 0)
                : 0;
            const mode =
              present > 0 && owns
                ? ((await this.roomModeService?.evaluate(
                    roomId,
                    present,
                    speakerCount,
                  )) ?? undefined)
                : undefined;
            if (!this.rooms.has(roomId)) return;
            // also refresh the Laravel-side activity TTL with a
            // COALESCED keep-alive, so a long-running (>24h) idle broadcast with
            // no join/leave churn stays correctly tracked rather than going
            // stale. Coalesced → at most one status POST per Room per window.
            this.statusCoalescer.submit(roomId, {
              is_live: present > 0,
              participant_count: present,
              ...(mode ? { mode } : {}),
              hosting_region: present > 0 ? config.AWS_REGION : null,
              hosting_ip:
                present > 0
                  ? config.PUBLIC_IP || config.MEDIASOUP_ANNOUNCED_IP || null
                  : null,
              hosting_port: present > 0 ? config.PORT : null,
            });
          })
          .catch((err) => {
            // The heartbeat is what heals the advisory participant count and
            // refreshes room:state's TTL. Sustained failure here is how a room
            // silently drifts or expires — count it, don't just log it.
            recordRedisDegradation("room-manager", "heartbeat-reconcile");
            reactError(
              err,
              { roomId },
              "Presence reconcile on heartbeat failed",
            );
          });
      }
    }, RoomManager.OWNERSHIP_HEARTBEAT_MS);
    // Don't keep the event loop (or tests) alive solely for the heartbeat.
    this.ownershipHeartbeat.unref?.();
  }

  /**
   * release seat RESERVATIONS whose reconnect grace
   * window has expired — the disconnected occupant never re-claimed within
   * SEAT_RETENTION_GRACE_MS. Redis-only: clients already rendered the leave at
   * disconnect time (leave-finalizer always emits seat:cleared/room:userLeft),
   * so there is nothing to broadcast here — the seat simply becomes takeable
   * again. Called from the ownership heartbeat on the CAS origin only.
   */
  private async sweepExpiredSeatReservations(roomId: string): Promise<void> {
    if (!this.seatRepository) return;
    const cleared = await this.seatRepository.sweepExpiredReservations(
      roomId,
      Date.now(),
      config.SEAT_RETENTION_GRACE_MS,
    );
    for (const { seatIndex, userId } of cleared) {
      logger.info(
        { roomId, seatIndex, userId },
        "Seat reservation expired — released via heartbeat sweep",
      );
    }
  }

  /**
   * evict every occupied seat >= newSeatCount after a live
   * shrink (room.updated sync). Delegates to seat-shrink-eviction.ts for the
   * atomic clear + producer-close + broadcast/targeted-emit sequence; no-ops
   * if seat persistence isn't wired (mirrors sweepExpiredSeatReservations).
   */
  async evictShrunkSeats(
    roomId: string,
    newSeatCount: number,
    clientManager: ClientManager,
  ): Promise<void> {
    if (!this.seatRepository) return;
    await evictShrunkSeats({
      roomId,
      newSeatCount,
      io: this.io,
      redis: this.redis,
      cascadeRelay: this.cascadeRelay,
      seatRepository: this.seatRepository,
      clientManager,
      getRoom: (id) => this.getRoom(id),
    });
  }

  /**
   * explicit demotion after losing the ownership claim to a
   * rival (detected by the heartbeat refresh, ≤~30s after the stall ends).
   * Three effects, all idempotent:
   *  - stop the HLS publisher so two origins never write the same stream
   *  - drop the cached ownership read so every owns-gate (mode flips, seat
   *    sweep, broadcast spawn) reads a fresh `false` immediately
   *  - meter the transfer — steady state is zero, alarms page on this.
   * Connected clients are NOT dropped: interactive audio keeps flowing through
   * this box until they naturally reconnect and Laravel's resolver routes them
   * to the new owner. The room's local cluster stays; only origin DUTIES stop.
   */
  private stepDownAsOrigin(roomId: string): void {
    this.roomRegistry?.forgetOwnerCache(roomId);
    this.broadcastOnRoomClosed?.(roomId);
    metrics.ownershipTransfers.inc({ kind: "stepped_down" });
    logger.error(
      { roomId, instanceId: config.INSTANCE_ID },
      "Ownership lost to a rival while holding the room — stepped down as origin",
    );
  }

  /** Stop the ownership heartbeat — called during graceful shutdown. */
  stopOwnershipHeartbeat(): void {
    if (this.ownershipHeartbeat) {
      clearInterval(this.ownershipHeartbeat);
      this.ownershipHeartbeat = null;
    }
  }

  /**
   * Graceful shutdown: give up the claims of every Room held here. No await before the
   * registry call: a close that already began has its claim delete queued ahead of ours,
   * and a later one sees the flag.
   */
  async releaseOwnership(): Promise<ReleaseResult> {
    this.ownershipReleased = true;
    if (!this.roomRegistry) return { rooms: 0, released: 0, failed: 0 };
    const roomIds = new Set([...this.rooms.keys(), ...this.roomsMovingAway.keys()]);
    return this.roomRegistry.releaseOwnership([...roomIds], config.INSTANCE_ID);
  }

  /** From here on joins answer `room_handover` and closes are skipped, until `unmarkMovingAway`. */
  markMovingAway(roomId: string): void {
    this.roomsMovingAway.set(roomId, { claimReleased: false, skippedClose: null });
  }

  isMovingAway(roomId: string): boolean {
    return this.roomsMovingAway.has(roomId);
  }

  /** Another box may own the Room by now, and its users may be there. */
  isClaimReleased(roomId: string): boolean {
    return this.roomsMovingAway.get(roomId)?.claimReleased ?? false;
  }

  /** ⚠️ Can also CLOSE the Room: a close skipped since the mark is carried out now. */
  unmarkMovingAway(roomId: string): void {
    const reason = this.roomsMovingAway.get(roomId)?.skippedClose;
    this.roomsMovingAway.delete(roomId);
    if (!reason || !this.rooms.has(roomId)) return;
    this.closeRoom(roomId, reason).catch((err) =>
      reactError(err, { roomId }, "Room close after a cancelled move failed", { level: "error" }),
    );
  }

  /** The mark stays: a rejoin here would win the claim back. */
  async releaseRoomClaim(roomId: string): Promise<ReleaseResult> {
    const move = this.roomsMovingAway.get(roomId);
    if (move) move.claimReleased = true;
    if (!this.roomRegistry) return { rooms: 0, released: 0, failed: 0 };
    return this.roomRegistry.releaseOwnership([roomId], config.INSTANCE_ID);
  }

  /** The Room is an edge here, or other instances pipe from it. */
  isCascaded(roomId: string): boolean {
    return (
      (this.cascadeCoordinator?.isEdgeRoom(roomId) ?? false) ||
      (this.cascadeRelay?.hasRemotes(roomId) ?? false)
    );
  }

  stopLivestreamRooms(): void {
    this.livestreamRooms.stopAll();
    this.livestreamHostAway.stopAll();
    this.livestreamHls?.stopAll();
  }

  /** Stops the Room's Livestream timers. Must run before its cluster closes. */
  private forgetLivestream(roomId: string): void {
    this.livestreamRooms.close(roomId);
    this.livestreamHostAway.close(roomId);
    this.livestreamHls?.onRoomClosed(roomId);
  }

  // The Host of a Livestream Room this instance hosts; null for an Audio Room.
  livestreamHostOf(roomId: string): string | null {
    return this.livestreamRooms.hostUserId(roomId);
  }

  getRoomCount(): number {
    return this.rooms.size;
  }

  /**
   * the rooms this instance hosts, for owned-scope
   * consumers (auto-close candidate filter) — the local answer that replaces
   * fleet-wide discovery under affinity.
   */
  listRoomIds(): string[] {
    return [...this.rooms.keys()];
  }

  /**
   * keep the Prometheus rooms gauge in lockstep with the rooms map.
   * Called on every add/remove so it can never drift between scrapes.
   */
  private syncRoomGauge(): void {
    metrics.roomsActive.set(this.rooms.size);
  }

  /**
   * every live client leg this instance
   * hosts, across every room. The statistics sweep's entry point — it holds
   * no room state of its own, so this is the only walk that sees them all.
   */
  listClientLegs(): ClientLegHandle[] {
    const handles: ClientLegHandle[] = [];
    for (const cluster of this.rooms.values()) {
      handles.push(...cluster.listClientLegs());
    }
    return handles;
  }

  /** Max listeners in any single room on this instance (for CloudWatch) */
  getMaxRoomListeners(): number {
    let max = 0;
    for (const cluster of this.rooms.values()) {
      const count = cluster.getListenerCount();
      if (count > max) max = count;
    }
    return max;
  }

  /**
   * Race condition safe: concurrent calls for same roomId coalesce.
   */
  async getOrCreateRoom(roomId: string): Promise<RoomMediaCluster> {
    let cluster = this.rooms.get(roomId);
    if (cluster) return cluster;

    let pending = this.creatingRooms.get(roomId);
    if (pending) return pending;

    pending = this.doCreateRoom(roomId);
    this.creatingRooms.set(roomId, pending);

    try {
      cluster = await pending;
      return cluster;
    } finally {
      this.creatingRooms.delete(roomId);
    }
  }

  /**
   * Internal room creation logic (called only once per roomId)
   */
  private async doCreateRoom(roomId: string): Promise<RoomMediaCluster> {
    logger.info({ roomId }, "Creating new room");

    const facts = await this.resolveRoomFacts(roomId);

    // 1. Create RoomMediaCluster (handles its own worker selection)
    const cluster = new RoomMediaCluster(
      this.workerManager,
      logger,
      selectRoomMediaProfile(facts.kind),
    );
    await cluster.initialize();

    // 2. Setup Active Speaker Detector
    if (cluster.audioObserver) {
      const detector = new ActiveSpeakerDetector(
        cluster.audioObserver,
        roomId,
        this.io,
      );
      detector.start();
      cluster.setActiveSpeakerDetector(detector);
    }

    let liveStarted = false;
    // do NOT register the cluster in `this.rooms` until Redis state
    // and Laravel are initialized. Registering early means a transient Redis or
    // Laravel failure leaves a permanently cached half-initialized "ghost room"
    // (no Redis state → never auto-closes; getOrCreateRoom fast-path keeps
    // returning the broken cluster). On any init failure we tear the cluster
    // down and release the CAS claim so the next join re-creates cleanly.
    try {
      // 3. Initialize State (source of truth for auto-close + participant count)
      // create-if-absent ONLY. room:state lives in the
      // per-REGION shared Redis, so a second instance in the region creating
      // its local cluster for the same room (same-region cascade edge)
      // must never clobber the origin's live state — an unconditional save
      // here reset participantCount/seatCount to defaults and reopened the
      // "default" seat-count claim window for the next joiner.
      const existingState = await this.stateRepo.get(roomId);
      liveStarted = existingState?.liveStartedAt !== undefined;
      if (!existingState) {
        await this.stateRepo.save({
          id: roomId,
          status: "ACTIVE",
          participantCount: 0,
          seatCount: 15, // Default; replaced ONLY by the room-establishing first join
          seatCountSource: "default", // first join may claim; then locked
          mode: "interactive", // every Room starts interactive; flips at the Listener threshold
          createdAt: Date.now(),
          lastActivityAt: Date.now(),
          ...(facts.isPrivate !== null && { isPrivate: facts.isPrivate }),
        });
      } else if (facts.kind !== "livestream" && facts.isPrivate !== null) {
        // A failure here must not tear down a Room that is already live.
        await this.stateRepo
          .setPrivate(roomId, facts.isPrivate)
          .catch((err) => reactError(err, { roomId }, "Failed to refresh the Room's private flag"));
      }
      if (facts.kind === "livestream" && facts.isPrivate !== null) {
        // Not awaited: its retries must not hold up the Room. A join after a failed first try can
        // read the older flag; the HLS tier's recheck corrects that once a retry has stored it.
        void this.storeLookedUpPrivate(roomId, facts.isPrivate, facts.lookupStartedAtMs);
      }

      // 4. Notify Laravel Live (including hosting info for cross-region cascade)
      await this.laravelClient.updateRoomStatus(roomId, {
        is_live: true,
        participant_count: 0,
        hosting_region: config.AWS_REGION,
        hosting_ip: config.PUBLIC_IP,
        hosting_port: config.PORT,
      });
    } catch (err) {
      logger.error(
        { err, roomId },
        "Room init failed after cluster create — tearing down to avoid ghost room",
      );
      await cluster
        .close()
        .catch((closeErr) =>
          reactError(
            closeErr,
            { roomId },
            "Cluster close during ghost-room cleanup failed",
            { level: "error" },
          ),
        );
      if (this.roomRegistry) {
        await this.roomRegistry
          .cleanup(roomId)
          .catch((rrErr) =>
            reactError(
              rrErr,
              { roomId },
              "CAS release during ghost-room cleanup failed",
              { level: "error" },
            ),
          );
      }
      throw err;
    }

    // 5. Only now is the room safe to serve — register it.
    this.rooms.set(roomId, cluster);
    this.syncRoomGauge();

    if (facts.kind === "livestream" && facts.ownerId !== null) {
      this.livestreamRooms.open(roomId, facts.ownerId);
      cluster.setOnProducerClosed(() => {
        this.livestreamHostAway.checkLost(roomId);
        this.livestreamHls?.onHostChanged(roomId);
      });
      this.livestreamHostAway.open(roomId, liveStarted);
    }

    return cluster;
  }

  private async readLookupStart(roomId: string): Promise<number | null> {
    try {
      return await this.stateRepo.clockMs();
    } catch (err) {
      // Never costs the Room. With no start, any noted lock or unlock counts as newer than the answer.
      reactError(err, { roomId }, "Failed to read the Redis time before the Room lookup");
      return null;
    }
  }

  /** A Room locked since the lookup began stays locked. Never costs the Room. */
  private async storeLookedUpPrivate(
    roomId: string,
    isPrivate: boolean,
    lookupStartedAtMs: number | null,
  ): Promise<void> {
    await retryAsync(() =>
      this.stateRepo.setPrivateFromLookup(roomId, isPrivate, lookupStartedAtMs),
    ).catch((err) => reactError(err, { roomId }, "Failed to store the Room's looked-up private flag"));
  }

  // Flag off: no Laravel call at all, so an Audio Room is created exactly as
  // before. Flag on: a failed lookup degrades to an Audio Room, never fails
  // room creation.
  private async resolveRoomFacts(roomId: string): Promise<ResolvedRoomFacts> {
    if (!config.LIVESTREAM_VIDEO_ENABLED) {
      return UNKNOWN_ROOM_FACTS;
    }
    const lookupStartedAtMs = await this.readLookupStart(roomId);
    try {
      const facts = await fetchRoomFacts(roomId, this.laravelClient);
      primeRoomOwner(roomId, facts.ownerId);
      return { ...facts, lookupStartedAtMs };
    } catch (err) {
      try {
        logger.warn(
          { roomId, err },
          "Room kind lookup failed — creating as an Audio Room",
        );
      } catch {
        // A throwing logger must not turn this fail-open path into a failed create.
      }
      return UNKNOWN_ROOM_FACTS;
    }
  }

  /**
   * Handle worker death: close all rooms that have the dead worker
   * in their cluster (source or distribution).
   * Now async so WorkerManager can await cleanup before re-creating.
   */
  private async handleWorkerDeath(workerPid: number): Promise<void> {
    const orphanedRooms: string[] = [];

    for (const [roomId, cluster] of this.rooms) {
      const workerPids = cluster.getWorkerPids();
      if (workerPids.includes(workerPid)) {
        orphanedRooms.push(roomId);
      }
    }

    if (orphanedRooms.length === 0) return;

    logger.warn(
      { workerPid, roomCount: orphanedRooms.length, roomIds: orphanedRooms },
      "Cleaning up rooms from dead worker",
    );

    const results = await Promise.allSettled(
      orphanedRooms.map((roomId) =>
        this.closeRoom(roomId, "worker_died").catch((err) => {
          reactError(
            err,
            { roomId, workerPid },
            "Error closing orphaned room",
            { level: "error" },
          );
          // Even if closeRoom fails, ensure we remove from local map
          this.rooms.delete(roomId);
          this.forgetLivestream(roomId);
          this.syncRoomGauge();
        }),
      ),
    );

    const failed = results.filter((r) => r.status === "rejected").length;
    if (failed > 0) {
      logger.error(
        { workerPid, failed, total: orphanedRooms.length },
        "Some orphaned rooms failed to close",
      );
    }
  }

  async closeRoom(roomId: string, reason = "host_left"): Promise<void> {
    // Another box may own the Room by now: a close here would delete its claim, Seats
    // and state.
    if (this.ownershipReleased) {
      logger.info({ roomId, reason }, "Room close skipped — ownership already released");
      return;
    }
    const move = this.roomsMovingAway.get(roomId);
    if (move) {
      move.skippedClose = reason;
      logger.info({ roomId, reason }, "Room close skipped — the Room is moving to another box");
      return;
    }

    const cluster = this.rooms.get(roomId);
    if (!cluster) {
      // no local cluster — either the Room was already closed
      // here (state gone → reap is a no-op) or it's an ORPHAN whose owning
      // instance/region died. The auto-close poller on a surviving same-region
      // peer detects the orphan via shared Redis (presence 0 region-wide, after
      // grace), but closeRoom used to no-op for it — leaving Laravel is_live:true
      // and stale hosting info forever. Reap the shared state so the Room ends
      // cleanly and any still-connected clients are told.
      await this.reapOrphanedState(roomId, reason);
      return;
    }

    logger.info({ roomId, reason }, "Closing room");

    this.forgetLivestream(roomId);

    // stop the HLS broadcast publisher before the cluster (and its
    // plain transports) go away, so no orphaned FFmpeg keeps encoding.
    this.broadcastOnRoomClosed?.(roomId);
    // drop the demote-damping streak for the closed room (leak guard).
    this.roomModeService?.forget(roomId);

    // 1. Notify Frontend (local + cross-region)
    const closePayload = { roomId, reason, timestamp: Date.now() };
    this.io.to(roomId).emit("room:closed", closePayload);
    if (this.cascadeRelay?.hasRemotes(roomId)) {
      this.cascadeRelay
        .relayToRemote(roomId, "room:closed", closePayload)
        .catch((err) =>
          reactError(err, { roomId }, "Failed to relay room close event", {
            level: "error",
          }),
        );
    }

    // 2. Notify Laravel (fire-and-forget — don't block mediasoup cleanup on Laravel).
    // flushNow sends the close immediately AND drops any buffered
    // participant update for this Room, so a coalesced/heartbeat is_live:true
    // can't land after the close and resurrect a dead Room.
    this.statusCoalescer
      .flushNow(roomId, endedStatus())
      .catch((err) =>
        reactError(err, { roomId }, "Laravel close status update failed", {
          level: "error",
        }),
      );

    // 3. Parallelize independent cleanup operations
    const cleanupOps: Promise<void>[] = [
      cluster.close(),
      this.stateRepo.delete(roomId),
      // disarm a live round's timer + drop its keys (no result
      // broadcast — the room is gone). Never rejects.
      cancelLuckyNumberRound(this.redis, roomId),
      // drop the Room Video keys (flag-gated). Never rejects.
      clearVideoPlayerForRoom(this.redis, roomId),
    ];
    if (this.seatRepository) {
      cleanupOps.push(this.seatRepository.clearRoom(roomId));
    }
    if (this.cascadeCoordinator) {
      cleanupOps.push(
        this.cascadeCoordinator.cleanup(roomId).catch((err) =>
          reactError(err, { roomId }, "Cascade cleanup failed", {
            level: "error",
          }),
        ),
      );
    }
    // Release CAS ownership claim so another instance can re-claim if a
    // new room with this id appears later (e.g., user re-opens after closing).
    if (this.roomRegistry) {
      cleanupOps.push(
        this.roomRegistry.cleanup(roomId).catch((err) =>
          reactError(err, { roomId }, "RoomRegistry cleanup failed", {
            level: "error",
          }),
        ),
      );
    }
    await Promise.all(cleanupOps);

    // Clean up owner cache to prevent memory leak
    clearRoomOwner(roomId);
    // drop presence grace bookkeeping so the map can't leak.
    this.presenceTracker?.forget(roomId);

    this.rooms.delete(roomId);
    // Again: a lock heard since the first call would stay for the Room's next live here.
    this.livestreamHls?.onRoomClosed(roomId);
    // the Room is now out of the map (no heartbeat can re-submit);
    // drop any status entry a heartbeat buffered mid-cleanup so the next window
    // tick can't flush a stale is_live:true for this closed Room.
    this.statusCoalescer.forget(roomId);
    this.syncRoomGauge();
  }

  /**
   * reap the SHARED state of a Room this instance does not
   * host locally. Used when closeRoom is asked to close an orphan whose owning
   * instance/region died — there is no local cluster to tear down, only shared
   * Redis + Laravel state to clean up so the Room ends cleanly.
   *
   * Safe against false-reaping a live Room: the only caller path is the
   * auto-close poller, which already proved region-wide presence == 0 past the
   * grace window (a Room live on a sibling instance reads presence > 0 via the
   * region's Redis adapter, so it never becomes a candidate). Cross-region Rooms
   * live in a different region's Redis and are never SCANned here.
   *
   * No-op when the state key is already gone (the Room was closed normally), so
   * a redundant closeRoom on an already-closed Room costs one Redis GET.
   */
  private async reapOrphanedState(
    roomId: string,
    reason: string,
  ): Promise<void> {
    const state = await this.stateRepo.get(roomId);
    if (!state) return;

    logger.warn(
      { roomId, reason },
      "Reaping orphaned room state (no local cluster — owning instance/region likely died)",
    );

    // Tell any clients still attached to this region (e.g. a reconnecter that
    // landed here) that the Room is gone, mirroring closeRoom's notification.
    this.io
      .to(roomId)
      .emit("room:closed", { roomId, reason, timestamp: Date.now() });

    // Mark Laravel not-live immediately AND drop any buffered participant update
    // so a coalesced is_live:true can't resurrect the dead Room (same contract
    // as closeRoom).
    await this.statusCoalescer
      .flushNow(roomId, endedStatus())
      .catch((err) =>
        reactError(
          err,
          { roomId },
          "Laravel not-live update failed during orphan reap",
          { level: "error" },
        ),
      );

    // NOTE: deliberately does NOT call roomRegistry.cleanup() here.
    // `cleanup` is an unconditional DEL of the CAS owner key (not delete-if-mine),
    // and this reap fires for a room this instance does not own. A genuine
    // orphan's owner key has already expired via its own short TTL
    // (OWNER_TTL_SECONDS=90s ≪ the 2-min activity window + grace that gates this
    // path), so there is nothing to release; deleting it would only risk wiping a
    // live sibling's fresh claim (split-brain surface). `claimOwnership` already
    // recovers a dead owner's key on the next re-open.
    const cleanupOps: Promise<void>[] = [
      this.stateRepo.delete(roomId),
      // an orphan's Room Video dies with it. Never rejects.
      clearVideoPlayerForRoom(this.redis, roomId),
    ];
    if (this.seatRepository) {
      cleanupOps.push(this.seatRepository.clearRoom(roomId));
    }
    await Promise.all(cleanupOps);

    clearRoomOwner(roomId);
    this.presenceTracker?.forget(roomId);
    this.statusCoalescer.forget(roomId);
  }

  // Synchronous — Map.get() has no async work
  getRoom(roomId: string): RoomMediaCluster | undefined {
    return this.rooms.get(roomId);
  }

  /**
   * Local-only eviction of a room's mediasoup cluster from this process.
   *
   * Unlike closeRoom(), this performs NO shared-state mutation: it does not emit
   * room:closed, does not notify Laravel, does not delete the shared room:state,
   * and — critically — does not release the CAS ownership key (which this
   * instance does not own for a ghost/edge room; releasing it would orphan the
   * real origin). Used to drop a stale/ghost cluster (e.g. an edge whose origin
   * closed but whose cluster was never removed) so a subsequent join re-runs
   * ownership resolution instead of being short-circuited by the leftover cluster.
   */
  async evictLocalRoom(roomId: string): Promise<void> {
    const cluster = this.rooms.get(roomId);
    if (!cluster) return;
    // Remove from the map first so a concurrent getRoom() can't hand out a
    // cluster that is mid-teardown.
    this.rooms.delete(roomId);
    this.forgetLivestream(roomId);
    this.presenceTracker?.forget(roomId);
    // this path deliberately does NOT release the CAS owner key
    // (it belongs to the real origin), but the cache-only entry for this room
    // must still be dropped so it can't leak across edge churn.
    this.roomRegistry?.forgetOwnerCache(roomId);
    // drop the demote-damping streak so it can't leak across edge churn.
    this.roomModeService?.forget(roomId);
    // stop any HLS publisher for this local cluster before it closes.
    this.broadcastOnRoomClosed?.(roomId);
    await cluster.close();
    this.syncRoomGauge();
    logger.info(
      { roomId },
      "Evicted local room cluster (ghost/edge — no shared-state mutation)",
    );
  }
}
