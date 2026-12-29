/**
 * Event Router
 * Routes Laravel events to appropriate Socket.IO targets
 *
 * Routing logic:
 * - user_id set, room_id null → emit to user's sockets
 * - room_id set, user_id null → emit to room
 * - both set → emit to user's sockets in that room context
 * - both null → broadcast to all
 */
import type { Server } from "socket.io";
import type { Redis } from "ioredis";
import type { Logger } from "@src/infrastructure/logger.js";
import type { UserSocketRepository } from "./user-socket.repository.js";
import type { LaravelEvent, EventRoutingResult, EventTarget } from "./types.js";
import { KNOWN_EVENT_SET, RELAY_EVENTS } from "./types.js";
import { metrics } from "@src/infrastructure/metrics.js";
import { syncVipLevelOnSockets } from "@src/domains/seat/vip.guard.js";
import type { ClientManager } from "@src/client/clientManager.js";
import type { User } from "@src/auth/types.js";
import type { RoomStateRepository } from "@src/domains/room/roomState.js";
import { syncUserProfileInMemory } from "@src/shared/profile-sync.js";
import { extractXp, persistUserXp } from "@src/shared/user-xp.js";
import { reactError } from "@src/shared/react-error.js";
import {
  acceptIfNotOlder,
  eventVersionMs,
  writeIfNewer,
  ROOM_BLOCK_VERSION_KEY,
  ROOM_UPDATED_VERSION_KEY,
} from "@src/infrastructure/event-ordering.js";
import { ActiveAppSlidesRepository } from "@src/domains/slide/index.js";
import { config } from "@src/config/index.js";
import type { RoomManager } from "@src/domains/room/roomManager.js";
import { RoomBlockRepository } from "@src/domains/room/room-block.repository.js";
import type { SeatRepository } from "@src/domains/seat/seat.repository.js";
import type { StatusCoalescer } from "@src/domains/room/status-coalescer.js";
import type { UserRoomRepository } from "./user-room.repository.js";
import { ROOM_PRIVATE_CHANGED } from "@src/domains/livestream-video/hls/playback.js";
import { LockWriter, type LockChange } from "@src/domains/livestream-video/hls/stored-lock.js";
import { ejectRoomMember } from "@src/domains/room/ejectRoomMember.js";
import { dropLuckyNumberPick } from "@src/domains/lucky-number/index.js";
import {
  ROOM_USER_ROLE_EVENT,
  retagRoomRoleOnLocalSockets,
  roleFromMembershipEvent,
} from "@src/domains/room/room-role.js";
import {
  buildFanoutClaimKey,
  claimFanoutEmit,
  releaseClaim,
} from "@src/infrastructure/event-dedup.js";
import { balanceAuthorityEnforcing, reconcileBalance, rewriteBalancePush } from "@src/domains/gift/balanceSync.js";
import { deliverLuckyRoomResult } from "@src/domains/gift/luckyDelivery.js";
import { observeLuckyResultLatency } from "@src/domains/gift/luckyLatency.js";
import {
  buildLuckyShownKey,
  claimLuckyShown,
  isLuckyShownEvent,
} from "@src/domains/gift/luckyShownClaim.js";
import { refreshNow as refreshGiftCatalogNow } from "@src/domains/gift/catalogCache.js";

interface ForceDisconnectPayload {
  reason: string;
  blocked_until?: string | null;
  blocked_reason?: string | null;
}

// null = the event says nothing usable about the lock.
function isPrivateFromRoomType(type: unknown): boolean | null {
  if (type === "private") return true;
  if (type === "public") return false;
  return null;
}

export class EventRouter {
  /** Records app-scope slides so late joiners can replay them (see room:join). */
  private readonly activeAppSlides: ActiveAppSlidesRepository;
  /** ADR 0017: Redis mirror of the Laravel block gate. */
  private readonly roomBlockRepo: RoomBlockRepository;
  private readonly lockWriter: LockWriter;

  constructor(
    private readonly io: Server,
    private readonly userSocketRepo: UserSocketRepository,
    private readonly clientManager: ClientManager,
    private readonly logger: Logger,
    private readonly redis: Redis,
    private readonly roomStateRepo?: RoomStateRepository,
    /**
     * force-close a room's cluster IF it is hosted on this
     * instance. Gated by the caller on local ownership so the unsafe
     * orphan-reap path is never taken from an admin force-close — a non-hosting
     * instance simply does nothing (Laravel reconciles the DB independently).
     */
    private readonly forceCloseLocalRoom?: (
      roomId: string,
      reason: string,
    ) => Promise<void>,
    /**
     * source of the shrink-eviction path (producer close +
     * seat:cleared/seat:evicted). Optional so existing unit tests that
     * construct EventRouter without it keep passing — syncRoomSettings simply
     * skips eviction (still updates seatCount) when unset.
     */
    private readonly roomManager?: RoomManager,
    /**
     * room-blocks/02 (ADR 0017): ejection machinery deps, driven by the
     * `room.member_removed` fanout instead of a direct client `room:kick`
     * emit. Optional so existing unit tests that construct EventRouter
     * without them keep passing — ejectMemberOnBlock simply no-ops (the
     * client still self-ejects on room.member_removed) when unset.
     */
    private readonly seatRepository?: SeatRepository,
    private readonly statusCoalescer?: StatusCoalescer,
    private readonly userRoomRepository?: UserRoomRepository,
  ) {
    this.activeAppSlides = new ActiveAppSlidesRepository(this.redis);
    this.roomBlockRepo = new RoomBlockRepository(this.redis, this.logger);
    this.lockWriter = new LockWriter({
      store: ({ roomId, isPrivate, versionMs }, isRetry) =>
        this.roomStateRepo!.setPrivate(roomId, isPrivate, versionMs, isRetry),
      onStoredLate: (change) => this.tellLock(change),
      logger: this.logger,
    });
  }

  async route(eventIn: LaravelEvent): Promise<EventRoutingResult> {
    let event: LaravelEvent = eventIn;
    if (!KNOWN_EVENT_SET.has(event.event)) {
      this.logger.error(
        { event: event.event, correlationId: event.correlation_id },
        "Unknown relay event — register in RELAY_EVENTS (types.ts) before publishing",
      );
      metrics.laravelEventsReceived.inc({
        event_type: "unknown",
        delivered: "rejected",
      });
      return { delivered: false, targetCount: 0, error: "Unknown event" };
    }

    // the re-check kick is only ever per user; without one it must not
    // fall through to a room / broadcast pass-through.
    if (event.event === RELAY_EVENTS.auth.RECHECK_DISCONNECT && event.user_id === null) {
      this.logger.warn(
        { correlationId: event.correlation_id },
        "auth.recheck_disconnect without user_id — dropped",
      );
      return { delivered: false, targetCount: 0, error: "Missing user_id" };
    }

    const startTime = Date.now();
    const target = this.determineTarget(event);
    metrics.laravelEventsInFlight.inc();

    this.logger.debug(
      {
        event: event.event,
        target,
        correlationId: event.correlation_id,
      },
      "Routing event",
    );

    // fleet-wide fan-out claim. Laravel fans the same
    // envelope to every instance AND every io.to().emit() rides the Redis
    // adapter fleet-wide — two redundant fan-outs, so an N-instance fleet
    // delivers each event N times per client. Every instance still runs its
    // per-instance work below (Redis mirrors, local socket-data sync, seat
    // ejection), but only the claim winner performs the adapter emit.
    // Fails open (no redis / no correlation id / Redis error → emit).
    let fanoutClaimKey: string | null = null;
    let shouldEmit = true;
    if (this.redis) {
      fanoutClaimKey = buildFanoutClaimKey(event);
      if (fanoutClaimKey !== null) {
        shouldEmit = await claimFanoutEmit(this.redis, fanoutClaimKey);
      }
    }
    if (!shouldEmit) {
      metrics.laravelEventsFanoutSuppressed.inc({ event_type: event.event });
    }

    // a lucky result is also delivered inline in the
    // gift batch response (giftBuffer.ts). Whichever path reaches MSAB first
    // shows it; this copy loses if the inline path already did. Only asked once
    // the fan-out claim is won (no point claiming for an emit we won't make) and
    // folded into `shouldEmit`, so a dropped copy takes the same "delivered, 0
    // targets" branch as a fan-out loser and skips the queued latency REACT.
    // Fails open (no redis / no reference_id / Redis error → emit).
    let luckyShownKey: string | null = null;
    if (shouldEmit && this.redis && isLuckyShownEvent(event.event)) {
      if (await claimLuckyShown(this.redis, event.event, event.payload)) {
        luckyShownKey = buildLuckyShownKey(event.event, event.payload);
      } else {
        shouldEmit = false;
        metrics.giftLuckyDuplicateDroppedTotal.inc({ event: event.event, path: "queued" });
      }
    }

    // gift-authority-tick-fanout 11: apply the backend's versioned snapshot
    // to the ledger BEFORE the client sees it, so a tap that races this push
    // is judged on the newer balance. Ordering across pushes is the script's
    // job (older versions are ignored). Never blocks delivery.
    if (event.event === RELAY_EVENTS.economy.BALANCE_UPDATED && event.user_id !== null) {
      const ledger = await reconcileBalance(
        event.user_id,
        event.payload as { coins?: unknown; version?: unknown },
        [],
        "push",
      );
      // ticket 12 (redis mode): the user sees SPENDABLE coins + seq, never
      // the raw db balance that a pending reservation would bounce above.
      if (balanceAuthorityEnforcing() && ledger !== null) {
        event = { ...event, payload: rewriteBalancePush(event.payload as Record<string, unknown>, ledger) };
      }
    }

    try {
      let result: EventRoutingResult;

      switch (target.type) {
        case "user":
        case "user_in_room":
          // the re-check kick never reaches the client as an event.
          result = shouldEmit && event.event !== RELAY_EVENTS.auth.RECHECK_DISCONNECT
            ? await this.emitToUser(target.userId, event.event, event.payload)
            : { delivered: true, targetCount: 0 };
          break;

        case "room":
          if (shouldEmit && event.event === RELAY_EVENTS.lucky.LUCKY_ROOM_RESULT) {
            // gift-authority-tick-fanout 14 / gift-backlog-and-lag 03: shared
            // with the inline batch-response path in giftBuffer.ts — see
            // deliverLuckyRoomResult's doc comment. Sender-only `lucky:result`
            // (routed as "user"/"user_in_room" above) is untouched by this.
            const localCount = deliverLuckyRoomResult(this.io, target.roomId, event.payload);
            result = { delivered: true, targetCount: localCount };
          } else {
            result = shouldEmit
              ? this.emitToRoom(target.roomId, event.event, event.payload)
              : { delivered: true, targetCount: 0 };
          }
          break;

        case "broadcast":
          result = shouldEmit
            ? this.emitToAll(event.event, event.payload)
            : { delivered: true, targetCount: 0 };
          break;
      }

      // we won the lucky shown-once claim but the
      // sender had no live socket, so nothing was shown. Hand the claim back so
      // the inline copy can still show it (mirrors the inline rule: no socket,
      // no claim). Only a user-targeted emit can come back undelivered. Fails
      // silent — an unreleased claim just expires with its TTL.
      if (luckyShownKey !== null && !result.delivered) {
        await releaseClaim(this.redis, luckyShownKey);
      }

      const durationMs = Date.now() - startTime;
      const durationSec = durationMs / 1000;

      this.logger.debug(
        {
          event: event.event,
          target,
          delivered: result.delivered,
          targetCount: result.targetCount,
          durationMs,
          correlationId: event.correlation_id,
        },
        "Event routed",
      );

      // RL-012 FIX: Duration metric now includes async routing time
      metrics.laravelEventProcessingDuration.observe(
        { event_type: event.event },
        durationSec,
      );

      metrics.laravelEventsReceived.inc({
        event_type: event.event,
        delivered: result.delivered ? "true" : "false",
      });

      // ─── REACT Stage: Post-relay side-effects (fire-and-forget) ───────────
      // These are the REACT layer of the INTENT → GATE → EXECUTE → REACT pipeline.
      // They run after the main relay (EXECUTE) and must be non-blocking.

      // REACT: tap → sender-sees-result, queued path.
      // Only the sender-targeted `lucky:result` (not `lucky:no-draw` /
      // `lucky:room-result`), only when THIS instance actually emitted it
      // (fan-out claim winner, sender had live sockets). The emitting instance
      // may differ from the one whose gate stamped `tapped_at`, so cross-box
      // NTP skew applies; luckyLatency.ts skips negatives. Never throws.
      if (
        shouldEmit &&
        result.delivered &&
        event.event === RELAY_EVENTS.lucky.LUCKY_RESULT &&
        (target.type === "user" || target.type === "user_in_room")
      ) {
        observeLuckyResultLatency("queued", event.payload);
      }

      // REACT
      if (
        result.delivered &&
        event.event === RELAY_EVENTS.vip.VIP_UPDATED &&
        event.user_id !== null
      ) {
        try {
          const vipLevel =
            typeof event.payload.vip_level === "number"
              ? event.payload.vip_level
              : 0;
          syncVipLevelOnSockets(this.io, event.user_id, vipLevel, this.userSocketRepo);

          // Broadcast to rooms so other participants see the VIP change
          const vipProfile = { vip_level: vipLevel } as Partial<User>;
          const affectedRooms = this.clientManager.updateUserProfile(
            event.user_id,
            vipProfile,
          );
          for (const roomId of affectedRooms) {
            this.io.to(roomId).emit("user:profile_updated", {
              user_id: event.user_id,
              profile: vipProfile,
            });
          }
        } catch (syncErr) {
          // Non-blocking — VIP sync failure should not break event routing
          this.logger.warn(
            { err: syncErr, userId: event.user_id },
            "Failed to sync VIP level on sockets",
          );
        }
      }

      // REACT: wealth/charm XP ride on balance.updated (the only XP write
      // path). Patch live sockets + broadcast so seat/chat badges update for
      // everyone, and persist so a reconnect doesn't revert to the stale JWT
      // snapshot (see src/shared/user-xp.ts).
      if (
        event.event === RELAY_EVENTS.economy.BALANCE_UPDATED &&
        event.user_id !== null
      ) {
        this.syncUserXp(event.user_id, event.payload);
      }

      if (
        event.event === RELAY_EVENTS.user.PROFILE_UPDATED &&
        event.user_id !== null
      ) {
        this.syncUserProfile(event.user_id, event.payload);
      }

      // REACT: Write user-level revocation key to local Redis
      if (
        event.event === RELAY_EVENTS.auth.REVOKE_TOKENS &&
        event.user_id !== null
      ) {
        this.writeRevocationKey(
          event.user_id,
          event.payload.revoked_at as number,
        );
      }

      // REACT: Force-disconnect all user sockets, fleet-wide. The
      // adapter path reaches every instance, so only the fan-out claim winner runs it —
      // a second instance would emit auth:force_disconnect twice.
      if (
        shouldEmit &&
        event.event === RELAY_EVENTS.auth.FORCE_DISCONNECT &&
        event.user_id !== null
      ) {
        await this.forceDisconnectUser(
          event.user_id,
          event.payload as unknown as ForceDisconnectPayload,
        );
      }

      // REACT: re-check kick — fleet-wide disconnect, no emit, seat grace kept.
      if (
        shouldEmit &&
        event.event === RELAY_EVENTS.auth.RECHECK_DISCONNECT &&
        event.user_id !== null
      ) {
        await this.recheckDisconnectUser(event.user_id);
      }

      if (
        result.delivered &&
        event.event === RELAY_EVENTS.room.ROOM_UPDATED &&
        event.room_id !== null
      ) {
        this.syncRoomSettings(
          String(event.room_id),
          event.payload,
          eventVersionMs(event.timestamp),
        );
      }

      // REACT: admin force-close. Fire-and-forget so routing never blocks on the
      // cluster teardown; the caller-supplied closer already no-ops unless this
      // instance hosts the room, so the unsafe orphan-reap path is never hit.
      if (
        event.event === RELAY_EVENTS.room.ROOM_FORCE_CLOSE &&
        event.room_id !== null &&
        this.forceCloseLocalRoom
      ) {
        this.forceCloseLocalRoom(String(event.room_id), "admin_force_close").catch(
          (err) =>
            reactError(err, { roomId: event.room_id }, "Admin force-close failed", {
              level: "error",
              logger: this.logger,
            }),
        );
      }

      // REACT: record app-scope slides (room_id null = broadcast to every room)
      // so a user joining a room mid-slide replays it from their join response.
      if (
        result.delivered &&
        event.event === RELAY_EVENTS.slide.SLIDE_PLAY &&
        event.room_id === null &&
        (event.payload as { scope?: string }).scope === "app"
      ) {
        this.activeAppSlides
          .record(event.payload)
          .catch((err) =>
            reactError(err, {}, "Failed to record active app slide", {
              logger: this.logger,
            }),
          );
      }

      // REACT: apply a block — Redis mirror + seat ejection, both behind ONE
      // ordering verdict. See applyRoomBlock for why they must not be gated
      // separately.
      if (event.event === RELAY_EVENTS.room.ROOM_MEMBER_REMOVED) {
        this.applyRoomBlock(event);
      }

      // REACT: keep seat/participant rank badges current
      // when membership changes mid-session. Room-broadcast copies only
      // (event.room_id set); the user-targeted duplicates carry no room.
      if (event.room_id !== null) {
        this.syncRoomRole(event, String(event.room_id), shouldEmit);
      }

      // REACT: mirror an unblock — delete the Redis key so a natural rejoin
      // succeeds immediately with no residual friction.
      if (event.event === RELAY_EVENTS.room.ROOM_USER_UNBLOCKED) {
        this.mirrorRoomUnblock(event.payload, eventVersionMs(event.timestamp));
      }

      // REACT: catalog changed, refresh this
      // instance's cache immediately instead of waiting for the next TTL
      // tick. No user/room to relay to (payload is `{updated_at}` only), so
      // this is the entire handling of the event on this instance.
      if (event.event === RELAY_EVENTS.gift.CATALOG_UPDATED) {
        refreshGiftCatalogNow();
      }

      return result;
    } catch (err) {
      // Hand the fan-out claim back so a redelivery of this envelope can still
      // emit — a throw after a won claim would otherwise silence the event
      // fleet-wide for the claim TTL.
      if (shouldEmit && fanoutClaimKey !== null) {
        void releaseClaim(this.redis, fanoutClaimKey);
      }
      // same for the lucky shown-once claim — a
      // redelivered (or inline) copy must not be dropped as a duplicate of an
      // emit that never happened.
      if (luckyShownKey !== null) {
        void releaseClaim(this.redis, luckyShownKey);
      }
      this.logger.error(
        {
          err,
          event: event.event,
          correlationId: event.correlation_id,
        },
        "Failed to route event",
      );

      // Count failed events so they're visible in Prometheus
      metrics.laravelEventsReceived.inc({
        event_type: event.event,
        delivered: "error",
      });

      return {
        delivered: false,
        targetCount: 0,
        error: err instanceof Error ? err.message : "Unknown error",
      };
    } finally {
      metrics.laravelEventsInFlight.dec();
    }
  }

  private determineTarget(event: LaravelEvent): EventTarget {
    const { user_id, room_id } = event;

    if (user_id !== null && room_id !== null) {
      return {
        type: "user_in_room",
        userId: user_id,
        roomId: String(room_id),
      };
    }

    if (room_id !== null) {
      return {
        type: "room",
        roomId: String(room_id),
      };
    }

    if (user_id !== null) {
      return {
        type: "user",
        userId: user_id,
      };
    }

    return { type: "broadcast" };
  }

  private async emitToUser(
    userId: number,
    event: string,
    payload: unknown,
  ): Promise<EventRoutingResult> {
    const socketIds = await this.userSocketRepo.getSocketIds(userId);

    if (socketIds.length === 0) {
      this.logger.debug({ userId, event }, "User has no active sockets");
      return { delivered: false, targetCount: 0 };
    }

    // Chain .to() for a single adapter call instead of N separate emits
    let target = this.io.to(socketIds[0]!);
    for (let i = 1; i < socketIds.length; i++) {
      target = target.to(socketIds[i]!);
    }
    target.emit(event, payload);

    return { delivered: true, targetCount: socketIds.length };
  }

  /**
   * The Redis adapter delivers fleet-wide, which is why route() lets only the
   * fan-out-claim winner call this. Local room count is
   * informational only (not a delivery gate).
   */
  private emitToRoom(
    roomId: string,
    event: string,
    payload: unknown,
  ): EventRoutingResult {
    this.io.to(roomId).emit(event, payload);
    const localCount = this.io.sockets.adapter.rooms.get(roomId)?.size ?? 0;

    return { delivered: true, targetCount: localCount };
  }

  /**
   * io.emit() broadcasts to all instances via Redis adapter.
   * targetCount reflects local sockets only (informational).
   */
  private emitToAll(event: string, payload: unknown): EventRoutingResult {
    this.io.emit(event, payload);
    const localCount = this.io.sockets.sockets.size;

    return { delivered: true, targetCount: localCount };
  }


  private syncUserXp(userId: number, payload: Record<string, unknown>): void {
    const xp = extractXp(payload);
    if (!xp) return;

    if (this.redis) void persistUserXp(this.redis, this.logger, userId, xp);
    syncUserProfileInMemory(
      this.io,
      this.clientManager,
      userId,
      xp,
      this.userSocketRepo,
    ).catch((err) => {
      reactError(err, { userId }, "Failed to sync user XP", {
        logger: this.logger,
      });
    });
  }

  private syncUserProfile(
    userId: number,
    payload: Record<string, unknown>,
  ): void {
    const profile = payload.profile as Partial<User> | undefined;
    if (!profile || typeof profile !== "object") {
      this.logger.warn(
        { userId },
        "user.profile.updated: missing or invalid profile in payload",
      );
      return;
    }

    syncUserProfileInMemory(
      this.io,
      this.clientManager,
      userId,
      profile,
      this.userSocketRepo,
    )
      .then((affectedRooms) => {
        this.logger.info(
          { userId, rooms: affectedRooms.size },
          "User profile synced",
        );
      })
      .catch((err) => {
        // Non-blocking — profile sync failure should not break event routing
        reactError(err, { userId }, "Failed to sync user profile", {
          logger: this.logger,
        });
      });
  }

  /**
   * Keeps MSAB's seat validation in sync without requiring a new user join.
   */
  private syncRoomSettings(
    roomId: string,
    payload: Record<string, unknown>,
    versionMs: number | null,
  ): void {
    if (!this.roomStateRepo) return;

    const room = payload.room as { max_seats?: number; type?: unknown } | undefined;
    const maxSeats = room?.max_seats;
    const seatsValid =
      typeof maxSeats === "number" &&
      maxSeats >= 1 &&
      maxSeats <= config.MAX_SEAT_COUNT;
    if (!seatsValid) {
      this.logger.warn(
        { roomId, maxSeats, max: config.MAX_SEAT_COUNT },
        "Rejected out-of-bounds maxSeats from room.updated",
      );
    }
    const isPrivate = isPrivateFromRoomType(room?.type);
    if (!seatsValid && isPrivate === null) return;

    // GATE: a `room.updated` older than the state already applied must not be
    // replayed. The shrink branch below evicts real occupants from their seats,
    // so a stale copy arriving after a newer one does not merely write a wrong
    // number — it throws people out of seats they legitimately hold.
    this.acceptsOrder(ROOM_UPDATED_VERSION_KEY(roomId), versionMs)
      .then(async (fresh) => {
        if (!fresh) {
          metrics.laravelEventsStaleRejected.inc({
            event_type: RELAY_EVENTS.room.ROOM_UPDATED,
          });
          this.logger.info(
            { roomId, maxSeats, isPrivate, versionMs },
            "Stale room.updated ignored — newer room state already applied",
          );
          return;
        }
        // Seats first: that path writes the whole state back, and every box runs it,
        // so a lock written earlier could be undone by an old copy.
        if (seatsValid) await this.applyRoomSeatCount(roomId, maxSeats);
        if (isPrivate !== null) await this.applyRoomPrivate({ roomId, isPrivate, versionMs });
      })
      .catch((err) => {
        // The two writes swallow their own failures, so this is the ordering guard, or a
        // throw while the lock was told to this box or to the others.
        reactError(err, { roomId }, "room.updated ordering guard failed", {
          logger: this.logger,
        });
      });
  }

  /**
   * EXECUTE half of `syncRoomSettings`, unchanged in behaviour — split out so
   * the staleness GATE above reads as one stage and this stays one stage.
   */
  private applyRoomSeatCount(roomId: string, maxSeats: number): Promise<void> {
    return this.roomStateRepo!
      .get(roomId)
      .then(async (state) => {
        // even when the value is unchanged, stamp the
        // source so a pending "default" (no join yet) can no longer be
        // claimed by a joiner's payload once Laravel has spoken.
        if (!state || (state.seatCount === maxSeats && state.seatCountSource === "laravel")) return;
        const previousSeatCount = state.seatCount;
        state.seatCount = maxSeats;
        state.seatCountSource = "laravel";
        await this.roomStateRepo!.save(state);

        this.logger.info(
          { roomId, maxSeats },
          "Room seatCount synced from room.updated",
        );

        // shrink only — evict displaced occupants. Grow
        // (maxSeats > previousSeatCount) never evicts, never emits.
        if (this.roomManager && maxSeats < previousSeatCount) {
          this.evictShrunkSeats(roomId, maxSeats);
        }
      })
      .catch((err) => {
        // Non-blocking — seatCount sync failure should not break event routing
        reactError(err, { roomId }, "Failed to sync room seatCount from room.updated", {
          logger: this.logger,
        });
      });
  }

  private async applyRoomPrivate(change: LockChange): Promise<void> {
    const result = await this.lockWriter.write(change);
    // Fail towards private: a lock is told all the same, an unlock only once it is stored.
    if (result === "stored" || (result === "failed" && change.isPrivate)) this.tellLock(change);
  }

  private tellLock(change: LockChange): void {
    this.roomManager?.onRoomPrivateChanged(change);
    // Reaches the other boxes, not this one. Only their HLS tier acts on it.
    if (config.LIVESTREAM_HLS_ENABLED) this.io.serverSideEmit(ROOM_PRIVATE_CHANGED, change);
  }

  /**
   * REACT: fire-and-forget shrink eviction, kept off the syncRoomSettings
   * promise chain so a slow eviction never delays the room.updated ack.
   */
  private evictShrunkSeats(roomId: string, newSeatCount: number): void {
    this.roomManager!
      .evictShrunkSeats(roomId, newSeatCount, this.clientManager)
      .catch((err) => {
        reactError(err, { roomId, newSeatCount }, "Failed to evict shrunk seats", {
          logger: this.logger,
        });
      });
  }

  /**
   * Write user-level revocation key to local Redis.
   * Any JWT with iat < revokedAt will be rejected by jwtValidator.
   * TTL matches JWT lifetime so the key auto-expires when no valid tokens remain.
   */
  private writeRevocationKey(userId: number, revokedAt: number): void {
    const key = `auth:user_revoked:${userId}`;
    const ttl = config.JWT_MAX_AGE_SECONDS; // 24h — matches JWT lifetime

    // A missing/garbage `revoked_at` used to be stringified straight into Redis
    // ("undefined"/"NaN"), which `jwtValidator` then compares numerically
    // against `iat` — a watermark that can never match, i.e. a revocation that
    // silently does nothing. Reject it loudly instead.
    if (!Number.isFinite(revokedAt)) {
      this.logger.error(
        { userId, revokedAt },
        "auth.revoke_tokens carried a non-numeric revoked_at — revocation NOT applied",
      );
      return;
    }

    // GATE: `revoked_at` is its own version — sender-authoritative and
    // monotonic — so a replayed revocation must never overwrite a newer one
    // with an older watermark, which would re-admit tokens minted in between.
    writeIfNewer(this.redis, key, revokedAt, ttl)
      .then((written) => {
        if (!written) {
          metrics.laravelEventsStaleRejected.inc({
            event_type: RELAY_EVENTS.auth.REVOKE_TOKENS,
          });
          this.logger.info(
            { userId, revokedAt },
            "Stale auth.revoke_tokens ignored — a newer revocation is already stored",
          );
          return;
        }
        this.logger.info(
          { userId, revokedAt },
          "User revocation key written to local Redis",
        );
      })
      .catch((err) => {
        reactError(
          err,
          { userId },
          "Failed to write user revocation key — user may reconnect with old JWT",
          { level: "error", logger: this.logger },
        );
      });
  }

  /**
   * ADR 0017: write the Redis block-gate mirror from a
   * `room.member_removed` fanout payload. `remaining_seconds` null/absent
   * (permanent flag set) writes with no TTL; otherwise `EX remaining_seconds`
   * so the key self-expires with no cleanup action.
   */
  private syncRoomRole(
    event: LaravelEvent,
    roomId: string,
    shouldEmit: boolean,
  ): void {
    const role = roleFromMembershipEvent(event.event, event.payload);
    const userId = event.payload.user_id;
    if (role === undefined || typeof userId !== "number") return;

    // Every instance re-tags its own sockets (next join snapshot stays
    // current); only the fan-out claim winner emits to the room.
    if (shouldEmit) {
      this.io.to(roomId).emit(ROOM_USER_ROLE_EVENT, { userId, role });
    }
    retagRoomRoleOnLocalSockets(
      this.io,
      this.userSocketRepo,
      roomId,
      userId,
      role,
    ).catch((err) =>
      reactError(err, { roomId, userId }, "Failed to re-tag room role on sockets", {
        logger: this.logger,
      }),
    );
  }

  private applyRoomBlock(event: LaravelEvent): void {
    const payload = event.payload;
    const roomId = payload.room_id;
    const userId = payload.user_id;
    if (typeof roomId !== "number" && typeof roomId !== "string") return;
    if (typeof userId !== "number") return;

    const permanent = payload.permanent === true;
    const remainingSeconds =
      typeof payload.remaining_seconds === "number"
        ? payload.remaining_seconds
        : null;
    const versionMs = eventVersionMs(event.timestamp);

    // GATE: block and unblock share one version marker per (room, user), so
    // whichever event is genuinely newer wins regardless of arrival order.
    //
    // The mirror write and the ejection MUST share this one verdict. Gating
    // only the mirror would let a stale block still throw the user off their
    // seat while writing no block — they would simply rejoin, so the reordering
    // would produce a visible eviction with no lasting state behind it. Partial
    // application is the failure this guard exists to prevent.
    this.acceptsOrder(ROOM_BLOCK_VERSION_KEY(String(roomId), userId), versionMs)
      .then((fresh) => {
        if (!fresh) {
          metrics.laravelEventsStaleRejected.inc({
            event_type: RELAY_EVENTS.room.ROOM_MEMBER_REMOVED,
          });
          this.logger.info(
            { roomId, userId, versionMs },
            "Stale room.member_removed ignored — a newer block state is already mirrored",
          );
          return;
        }

        // Unified kick path (ADR 0017) — ejection machinery
        // previously in the retired `room:kick` socket handler, now driven by
        // this fanout ingest. Fire-and-forget: the client also self-ejects
        // (leaveRoom + navigate) on room.member_removed, so a failed/slow
        // ejection degrades to eventual consistency, never blocks routing.
        //
        // Laravel emits this event twice (user-targeted and room-broadcast) and
        // each envelope carries only ONE of user_id/room_id. Gate on the
        // room-broadcast copy so the ejection runs exactly once per kick. The
        // guard above admits both copies — they carry the same version, and it
        // accepts ties — so this copy still reaches the ejection.
        if (event.room_id !== null) {
          this.ejectMemberOnBlock(String(event.room_id), userId);
        }

        return this.roomBlockRepo.writeBlock(
          String(roomId),
          userId,
          permanent ? null : remainingSeconds,
        );
      })
      .catch((err) =>
        reactError(err, { roomId, userId }, "Failed to mirror room block into Redis", {
          logger: this.logger,
        }),
      );
  }

  /**
   * ADR 0017: delete the Redis block-gate mirror from a
   * `room.user_unblocked` fanout payload.
   */
  private mirrorRoomUnblock(
    payload: Record<string, unknown>,
    versionMs: number | null,
  ): void {
    const roomId = payload.room_id;
    const userId = payload.user_id;
    if (typeof roomId !== "number" && typeof roomId !== "string") return;
    if (typeof userId !== "number") return;

    // GATE: same marker the block path stamps. Without it, a block delayed by a
    // delivery retry could land after the unblock that supersedes it and
    // re-lock a user who was already let back in — the delete leaves no trace
    // for a late block to notice.
    this.acceptsOrder(ROOM_BLOCK_VERSION_KEY(String(roomId), userId), versionMs)
      .then((fresh) => {
        if (!fresh) {
          metrics.laravelEventsStaleRejected.inc({
            event_type: RELAY_EVENTS.room.ROOM_USER_UNBLOCKED,
          });
          this.logger.info(
            { roomId, userId, versionMs },
            "Stale room.user_unblocked ignored — a newer block state is already mirrored",
          );
          return;
        }
        return this.roomBlockRepo.deleteBlock(String(roomId), userId);
      })
      .catch((err) =>
        reactError(err, { roomId, userId }, "Failed to delete room block Redis mirror", {
          logger: this.logger,
        }),
      );
  }

  /**
   * GATE: has a newer version of this entity already been applied?
   *
   * `versionMs === null` means the envelope carried no usable timestamp, so
   * there is nothing to compare — the event is applied, preserving the
   * pre-guard behaviour rather than dropping it. Redis failures resolve to
   * `true` inside `acceptIfNotOlder` for the same fail-open reason.
   */
  private acceptsOrder(
    versionKey: string,
    versionMs: number | null,
  ): Promise<boolean> {
    if (versionMs === null) return Promise.resolve(true);
    return acceptIfNotOlder(this.redis, versionKey, versionMs);
  }

  /**
   * ADR 0017: run the ejection machinery (seat clear,
   * force socket.leave, participant count + Laravel status update) for a
   * user just blocked via the unified kick path. No-ops when the optional
   * ejection deps weren't supplied (e.g. unit tests constructing EventRouter
   * without them) — the client's own self-eject on room.member_removed still
   * covers ejection in that case.
   */
  private ejectMemberOnBlock(roomId: string, userId: number): void {
    if (!this.seatRepository || !this.roomStateRepo || !this.statusCoalescer || !this.userRoomRepository) {
      return;
    }

    ejectRoomMember(
      {
        io: this.io,
        seatRepository: this.seatRepository,
        clientManager: this.clientManager,
        roomStateRepo: this.roomStateRepo,
        statusCoalescer: this.statusCoalescer,
        userRoomRepository: this.userRoomRepository,
        logger: this.logger,
        // producer + music-mutex cleanup on kick — no-ops
        // if roomManager wasn't supplied (mirrors the eviction-deps pattern).
        redis: this.redis,
        cascadeRelay: this.roomManager?.getCascadeRelay() ?? null,
        getRoom: this.roomManager ? (id: string) => this.roomManager!.getRoom(id) : undefined,
        livestreamHostOf: this.roomManager
          ? (id: string) => this.roomManager!.livestreamHostOf(id)
          : undefined,
      },
      roomId,
      userId,
    ).catch((err) =>
      reactError(err, { roomId, userId }, "Failed to eject room member on block", {
        logger: this.logger,
      }),
    );
  }

  /**
   * Force kick (Account Block, Sign out everywhere), fleet-wide.
   *
   * Wayfinder 01: the old version only touched sockets local to the consuming
   * instance, and in sqs mode exactly one instance consumes each event, so with two
   * instances the kick missed about half the time. This uses the same Redis-adapter
   * path as emitToUser: the socket ids from the per-user socket set, then
   * `io.to(sids)` / `io.in(sids)`, which reach whichever instance holds each socket.
   *
   * 1. Free the seat with NO grace: `leaveSeat` clears every seat the user holds in
   *    Redis (reserved or not) and seat:cleared goes out fleet-wide. Done first so the
   *    seat is never shown as reserved.
   * 2. Emit `auth:force_disconnect` with Laravel's payload unchanged (the app routes
   *    on `reason`: `blocked` → /blocked, anything else → session ended).
   * 3. Disconnect. Each socket then takes the ordinary disconnect path on the instance
   *    that holds it (finalizeLeave: transports closed, roster, presence count,
   *    lifecycle hooks such as the music player), which finds no seat left to reserve.
   *    The emit and the disconnect request leave on the same adapter pub connection and
   *    arrive on the same sub connection, so the emit is written before the close —
   *    keep them on one adapter.
   */
  private async forceDisconnectUser(
    userId: number,
    payload: ForceDisconnectPayload,
  ): Promise<void> {
    const roomId = this.userRoomRepository
      ? await this.userRoomRepository.getUserRoom(userId)
      : null;
    if (roomId !== null) {
      await this.freeSeatOnKick(roomId, userId);
    }

    const socketIds = await this.userSocketRepo.getSocketIds(userId);
    if (socketIds.length > 0) {
      this.io.to(socketIds).emit("auth:force_disconnect", payload);
      this.io.in(socketIds).disconnectSockets(true);
    }

    this.logger.warn(
      {
        userId,
        socketCount: socketIds.length,
        roomId,
        reason: payload.reason,
      },
      "User force-disconnected fleet-wide",
    );
  }

  /**
   * Re-check kick (IP / Device Block): drop every socket of the user
   * fleet-wide with no client emit and no seat clear. The ordinary disconnect path
   * then reserves a seated user's slot for the normal grace, so an innocent account
   * on the blocked IP or device reconnects — Laravel re-checks it on the MSAB token
   * refresh — and keeps the seat. A blocked one is refused there and the grace lapses.
   */
  private async recheckDisconnectUser(userId: number): Promise<void> {
    const socketIds = await this.userSocketRepo.getSocketIds(userId);

    if (socketIds.length > 0) {
      this.io.in(socketIds).disconnectSockets(true);
    }

    this.logger.info(
      { userId, socketCount: socketIds.length },
      "User re-check-disconnected fleet-wide",
    );
  }

  /**
   * The seat half of the force kick: release every seat the user holds, no grace, and
   * tell the room. Never throws — a failed release must not stop the disconnect (the
   * seat then lapses after the normal grace).
   */
  private async freeSeatOnKick(roomId: string, userId: number): Promise<void> {
    if (!this.seatRepository) {
      return;
    }

    try {
      const seatResult = await this.seatRepository.leaveSeat(roomId, String(userId));
      if (seatResult.success) {
        const cleared = seatResult.clearedSeatIndices ?? [seatResult.seatIndex];
        for (const seatIndex of cleared) {
          this.io.to(roomId).emit("seat:cleared", { seatIndex, userId });
        }
        // a vacated Seat can never win — drop the pick. finalizeLeave
        // only drops it when it clears the seat itself, and it finds none left (REACT).
        void dropLuckyNumberPick(this.redis, roomId, String(userId));
      }
    } catch (err) {
      reactError(err, { roomId, userId }, "Failed to free seat on force kick", {
        logger: this.logger,
      });
    }
  }
}
