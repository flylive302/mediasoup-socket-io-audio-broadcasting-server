/**
 * LeaveFinalizer — the ONE symmetric room-leave teardown.
 *
 * Used by BOTH the explicit `room:leave` path (via `performRoomLeave`) and the
 * `disconnect` path, so the backend is updated identically on every leave route
 * (disconnect — the dominant mobile leave — previously never
 * told Laravel `is_live`/`participant_count`, leaving phantom-live Rooms).
 *
 * Presence-authoritative: the new participant count comes from real socket
 * membership (`PresenceTracker`), NOT a `-1` on the drift-prone integer. On the
 * disconnect path Socket.IO has already removed the socket from its rooms by the
 * time `disconnect` fires; on the explicit path we `socket.leave()` first — so
 * either way the leaver is excluded and both paths produce the same count.
 */
import { config } from "@src/config/index.js";
import { logger } from "@src/infrastructure/logger.js";
import { fetchSocketsSafe } from "@src/shared/fetch-sockets-safe.js";
import { emitToRoom } from "@src/shared/room-emit.js";
import { reactError } from "@src/shared/react-error.js";
import { recordRedisDegradation } from "@src/shared/redis-degradation.js";
import { dropLuckyNumberPick } from "@src/domains/lucky-number/index.js";
import { announcesLeave } from "@src/domains/livestream-video/livestream-video.gates.js";
import { closeUserMic } from "@src/domains/media/close-user-mic.js";
import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";
import type { ClientData } from "@src/client/clientManager.js";
import type { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";

export interface FinalizeLeaveOptions {
  /** True when invoked from the `disconnect` handler (socket already gone). */
  viaDisconnect: boolean;
  /**
   * Called once the Seat, the user's record and the roster events are out. Only the
   * presence count is left then, and it waits for seconds when a fleet peer is gone.
   */
  onLeft?: (() => void) | undefined;
}

/**
 * GATE: does `userId` hold another CONNECTED socket in `roomId` on this
 * instance, other than `socket`? Same-instance is the right scope: Laravel
 * pins every join of a room to its CAS owner, so a reconnect lands here.
 */
export function hasOtherLiveSocketInRoom(
  socket: Socket,
  context: AppContext,
  userId: number,
  roomId: string,
): boolean {
  const siblings = context.clientManager.getSocketIdsByUserInRoom(userId, roomId);
  return siblings.some(
    (sid) => sid !== socket.id && socket.nsp.sockets.get(sid)?.connected === true,
  );
}

/** This client's mediasoup transports in one Room. Run before clearClientRoom(), which forgets them. */
export function closeClientTransports(
  client: ClientData | undefined,
  cluster: RoomMediaCluster | undefined,
): void {
  if (!client || !cluster) return;
  for (const [transportId] of client.transports) {
    try {
      const transport = cluster.getTransport(transportId);
      if (transport && !transport.closed) transport.close();
    } catch {
      // Worker may already be gone — nothing to clean up.
    }
  }
}

/**
 * Returns the post-leave presence count, or null if the count could not be read.
 */
export async function finalizeLeave(
  socket: Socket,
  context: AppContext,
  roomId: string,
  options: FinalizeLeaveOptions,
): Promise<number | null> {
  const userId = socket.data.user.id;
  const {
    roomManager,
    clientManager,
    seatRepository,
    autoCloseService,
    userRoomRepository,
    presenceTracker,
    statusCoalescer,
    cascadeRelay,
  } = context;

  const cluster = roomManager.getRoom(roomId);
  closeClientTransports(clientManager.getClient(socket.id), cluster);

  // Stale-socket disconnect: a phone that loses
  // its connection silently opens a NEW socket and re-joins at once; the OLD
  // socket only dies ~60 s later by ping timeout. Running the full leave for
  // that stale socket marked the seat `disconnectedAt` (swept 120 s later —
  // "Seat reservation expired"), broadcast seat:cleared + room:userLeft for a
  // user who was live and speaking on the new socket, and wiped their
  // user→room mapping. GATE: if this user still has another connected socket
  // in this room, this socket is stale — its transports are already closed
  // above; drop its tracking and stop. The seat, the roster and Laravel's
  // count all belong to the live socket.
  if (options.viaDisconnect && hasOtherLiveSocketInRoom(socket, context, userId, roomId)) {
    clientManager.clearClientRoom(socket.id);
    logger.info(
      { roomId, userId, socketId: socket.id },
      "Stale socket disconnect ignored — user still live on a newer socket in this room",
    );
    options.onLeft?.();
    return null;
  }

  // The claim of a moved Room went before this leave was done: the user may be back on the
  // new box, where a reserved Seat would be swept from under them.
  const isBackOnNewBox = async () =>
    options.viaDisconnect &&
    roomManager.isClaimReleased(roomId) &&
    (await fetchSocketsSafe(context.io, roomId, logger)).some(
      (other) => other.id !== socket.id && Number(other.data?.user?.id) === userId,
    );
  if (await isBackOnNewBox()) {
    clientManager.clearClientRoom(socket.id);
    return null;
  }

  // on a genuine socket death
  // (viaDisconnect) a seated user's slot is RESERVED in Redis for the reconnect
  // grace window — nobody else can take it, and a rejoin within grace re-seats
  // them — but to every client this is a normal, fully visible leave. No event
  // is ever suppressed: the roster (live sockets) and the rendered seats stay
  // consistent by construction, which is what the old "retain in place +
  // suppress seat:cleared/room:userLeft" design broke (ghost seats, roster/seat
  // snapshot skew). Reservation is gated to rooms this instance serves from its
  // own authoritative Redis (origin / single-instance): a cross-region edge's
  // local Redis is not the seat's source of truth. An explicit room:leave never
  // reserves.
  const reserveEligible =
    options.viaDisconnect &&
    !(context.cascadeCoordinator?.isEdgeRoom(roomId) ?? false);
  const reservedIndices = reserveEligible
    ? await seatRepository.reserveSeat(roomId, String(userId), Date.now())
    : [];
  const reserved = reservedIndices.length > 0;
  if (await isBackOnNewBox()) {
    if (reserved) {
      await seatRepository.reclaimSeat(
        roomId,
        String(userId),
        Date.now(),
        config.SEAT_RETENTION_GRACE_MS,
      );
    }
    clientManager.clearClientRoom(socket.id);
    return null;
  }

  // EXECUTE
  // A reserved seat keeps its Redis entry (marked disconnectedAt) so seat:take
  // rejects others during grace; a non-reserved leave releases it outright.
  const seatResult = reserved
    ? ({ success: false, error: "" } as const)
    : await seatRepository.leaveSeat(roomId, String(userId));
  // The leaver's own transports are closed above; this reaches their other devices.
  if (seatResult.success) closeUserMic(roomId, userId, "room-leave", context);
  // A late leave must not clear the Room the same socket has entered since.
  if (clientManager.getClient(socket.id)?.roomId === roomId) {
    clientManager.clearClientRoom(socket.id);
  }
  await Promise.all([
    userRoomRepository.clearUserRoom(userId, roomId),
    autoCloseService.recordActivity(roomId),
  ]);

  // REACT — emit BEFORE socket.leave so members still receive these. Always
  // emitted: clients render the leave immediately whether or not the seat is
  // silently reserved server-side.
  // leaveSeat clears EVERY seat the user held; clear them all on clients.
  const clearedIndices = reserved
    ? reservedIndices
    : seatResult.success
      ? (seatResult.clearedSeatIndices ?? [seatResult.seatIndex])
      : [];
  for (const seatIndex of clearedIndices) {
    emitToRoom(
      socket,
      roomId,
      "seat:cleared",
      { seatIndex, userId: Number(userId) },
      cascadeRelay,
    );
  }
  // The Room was cleared above, so naming it again means this leave hung and a newer
  // join of the same Room went ahead: the user stays in.
  const isBackIn = clientManager.getClient(socket.id)?.roomId === roomId;
  if (!isBackIn && announcesLeave(cluster?.kind, () => roomManager.livestreamHostOf(roomId), userId)) {
    emitToRoom(socket, roomId, "room:userLeft", { userId }, cascadeRelay);
  }

  // whether the seat was released or merely reserved, the
  // leaver is off their Seat for the rest of the round — drop the pick. A
  // reconnect inside grace gets the snapshot and may pick again.
  if (clearedIndices.length > 0) {
    void dropLuckyNumberPick(context.redis, roomId, String(userId));
  }

  // On disconnect the socket is already out of its rooms; this is a harmless
  // no-op there and the authoritative leave on the explicit path.
  if (!isBackIn) socket.leave(roomId);
  options.onLeft?.();

  // Presence-authoritative count (leaver now excluded), and heal the advisory
  // integer to it. THIS is the symmetric backend update both paths share.
  // coalesced — at most one status update per Room per window, so a
  // leave storm (e.g. mass disconnect) can no longer 429-flood Laravel. A truly
  // empty Room's is_live:false rides the same window; the actual Room teardown is
  // driven by AutoCloseEvaluator/closeRoom (which flushes immediately), not here.
  // `reconcile` fans out over the Redis adapter and REJECTS
  // after `requestsTimeout` whenever a fleet peer is absent (mid-roll, crashed).
  // That rejection must not abort the leave — the teardown above is already
  // done-issues, and the disconnect path's caller-side cleanup (unregisterSocket,
  // lifecycle hooks) still has to run. On failure: skip the status submit (the
  // ownership heartbeat re-reconciles owned Rooms ~30s later) and return null.
  let newCount: number | null = null;
  try {
    newCount = await presenceTracker.reconcile(roomId);
  } catch (err) {
    // this is the symmetric leave path for BOTH explicit
    // leave and disconnect. When it fails the status submit is skipped entirely,
    // so Laravel keeps the old is_live/participant_count until the ~30s
    // ownership heartbeat re-reconciles — and if that is failing too (same
    // Redis), the room stays phantom-live indefinitely. Behaviour unchanged;
    // this just makes the degradation visible to alerting.
    recordRedisDegradation("room-manager", "leave-reconcile");
    reactError(
      err,
      { roomId, userId },
      "Presence reconcile on leave failed — status update deferred to heartbeat",
      { logger },
    );
  }
  if (newCount !== null) {
    const isLive = newCount > 0;
    statusCoalescer.submit(roomId, {
      is_live: isLive,
      participant_count: newCount,
      hosting_region: isLive ? config.AWS_REGION : null,
      hosting_ip: isLive
        ? config.PUBLIC_IP || config.MEDIASOUP_ANNOUNCED_IP || null
        : null,
      hosting_port: isLive ? config.PORT : null,
    });
  }

  logger.debug(
    {
      roomId,
      userId,
      viaDisconnect: options.viaDisconnect,
      newCount,
      seatCleared: seatResult.success || reserved,
      // seat reserved in Redis for the grace window
      // (clients already saw it cleared; only seat:take is blocked).
      seatReserved: reserved,
      reservedSeatIndices: reserved ? reservedIndices : undefined,
    },
    "Room leave finalized",
  );

  return newCount;
}
