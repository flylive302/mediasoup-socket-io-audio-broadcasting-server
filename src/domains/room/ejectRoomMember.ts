/**
 * Room member ejection (ADR 0017 — unified kick path).
 *
 * Kicking a user is now Laravel-authoritative: `POST /rooms/{room}/blocks`
 * creates the block, then Laravel's event fanout publishes
 * `room.member_removed`. MSAB no longer accepts a direct client `room:kick`
 * emit — this module is the ejection machinery that WAS in the retired
 * `kick-user.handler.ts`, now driven by the EventRouter's fanout ingest
 * instead of a socket handler.
 */
import type { Server } from "socket.io";
import type { Redis } from "ioredis";
import type { Logger } from "@src/infrastructure/logger.js";
import type { SeatRepository } from "@src/domains/seat/seat.repository.js";
import type { ClientManager } from "@src/client/clientManager.js";
import type { RoomStateRepository } from "@src/domains/room/roomState.js";
import type { StatusCoalescer } from "@src/domains/room/status-coalescer.js";
import type { UserRoomRepository } from "@src/integrations/laravel/user-room.repository.js";
import type { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import type { CascadeRelay } from "@src/domains/cascade/cascade-relay.js";
import { config } from "@src/config/index.js";
import { closeAllUserProducers } from "@src/shared/producer-cleanup.js";
import { fetchSocketsSafe } from "@src/shared/fetch-sockets-safe.js";
import { releaseMusicPlayerForUser } from "@src/domains/audio-player/audio-player.handler.js";
import { releaseVideoPlayerForUser } from "@src/domains/video-player/index.js";
import { dropLuckyNumberPick } from "@src/domains/lucky-number/index.js";
import { announcesLeave } from "@src/domains/livestream-video/livestream-video.gates.js";

export interface EjectRoomMemberDeps {
  io: Server;
  seatRepository: SeatRepository;
  clientManager: ClientManager;
  roomStateRepo: RoomStateRepository;
  statusCoalescer: StatusCoalescer;
  userRoomRepository: UserRoomRepository;
  logger: Logger;
  /**
   * dj-talk-over/02: optional so existing callers/tests that construct these
   * deps without media access keep passing — producer/music cleanup below
   * simply no-ops when unset (the room's producers leak until the socket
   * itself disconnects/leaves, same as before this slice).
   */
  redis?: Redis | undefined;
  cascadeRelay?: CascadeRelay | null | undefined;
  getRoom?: ((roomId: string) => RoomMediaCluster | undefined) | undefined;
  livestreamHostOf?: ((roomId: string) => string | null) | undefined;
}

/** A socket of this instance or, through the Redis adapter, of another one. */
export interface EjectTarget {
  readonly id: string;
  readonly rooms: ReadonlySet<string>;
  leave(roomId: string): unknown;
}

/**
 * `knownSockets`: the user's sockets in this Room, when the caller already has them.
 * It saves the lookup of every member of the Room. A kick has to look them up. The
 * record `user:{id}:room` is then left alone: it already names the user's new Room.
 */
export async function ejectRoomMember(
  deps: EjectRoomMemberDeps,
  roomId: string,
  targetUserId: number,
  knownSockets?: readonly EjectTarget[],
): Promise<void> {
  const {
    io,
    seatRepository,
    clientManager,
    roomStateRepo,
    statusCoalescer,
    userRoomRepository,
    logger,
    redis,
    cascadeRelay,
    getRoom,
    livestreamHostOf,
  } = deps;
  const targetUserIdStr = String(targetUserId);

  // 1. Clear the user's seat if seated (clear every seat they held).
  const seatResult = await seatRepository.leaveSeat(roomId, targetUserIdStr);
  if (seatResult.success) {
    const cleared = seatResult.clearedSeatIndices ?? [seatResult.seatIndex];
    for (const seatIndex of cleared) {
      io.to(roomId).emit("seat:cleared", { seatIndex, userId: targetUserId });
    }
    logger.debug(
      { roomId, targetUserId, clearedSeatIndices: cleared },
      "Ejected user's seat cleared",
    );
    // a vacated Seat can never win — drop the pick (REACT).
    if (redis) void dropLuckyNumberPick(redis, roomId, targetUserIdStr);
  }

  // 2. Force every one of the target's sockets out of the Socket.IO room
  // (cross-node safe via fetchSockets()). The client also self-ejects on
  // receiving room.member_removed (leaveRoom + navigate away); this is the
  // server-side guarantee that holds even if the client ignores it.
  const targetSockets: readonly EjectTarget[] =
    knownSockets ??
    (await fetchSocketsSafe(io, roomId, logger)).filter(
      (socket) => String(socket.data?.user?.id) === targetUserIdStr,
    );

  let ejected = 0;
  for (const targetSocket of targetSockets) {
    const localClient = clientManager.getClient(targetSocket.id);
    // The awaits above took time: this socket may have moved to another Room.
    const isStillHere = localClient?.roomId === roomId;
    // A kick counts this instance's sockets only. `knownSockets` can name those of
    // other instances, and nobody else will count them.
    if (knownSockets ? targetSocket.rooms.has(roomId) : isStillHere) ejected++;
    targetSocket.leave(roomId);

    if (localClient && isStillHere) {
      // close EVERY producer (mic + music) this ejected
      // user holds BEFORE clearClientRoom wipes the tracking map — otherwise
      // the underlying mediasoup producers keep flowing to the room after
      // the user has been kicked. No-ops if media deps weren't supplied.
      if (getRoom) {
        closeAllUserProducers(localClient, targetUserId, roomId, getRoom(roomId), {
          reason: "eject",
        });
      }
      clientManager.clearClientRoom(targetSocket.id);
    }
  }

  // a kicked DJ's music must not keep flowing — release the
  // room's music mutex + broadcast stop if they held it (no-op otherwise).
  // No-op if redis/cascadeRelay deps weren't supplied.
  if (redis) {
    await releaseMusicPlayerForUser(redis, io, roomId, targetUserId, cascadeRelay ?? null);
    // same for a kicked Controller's Room Video. No
    // live-socket guard — every one of their sockets was just forced out.
    if (config.VIDEO_PLAYER_ENABLED) {
      await releaseVideoPlayerForUser(redis, io, roomId, targetUserId, cascadeRelay ?? null);
    }
  }

  // 3. Update room state + Laravel status (coalesced) + clear cached room membership.
  const [newCount] = await Promise.all([
    roomStateRepo.adjustParticipantCount(roomId, ejected > 0 ? -ejected : 0),
    knownSockets ? undefined : userRoomRepository.clearUserRoom(targetUserId, roomId),
  ]);

  if (newCount !== null) {
    const isLive = newCount > 0;
    statusCoalescer.submit(roomId, {
      is_live: isLive,
      participant_count: newCount,
      hosting_region: isLive ? config.AWS_REGION : null,
      hosting_ip: isLive ? (config.PUBLIC_IP || config.MEDIASOUP_ANNOUNCED_IP || null) : null,
      hosting_port: isLive ? config.PORT : null,
    });
  }

  // 4. Broadcast to remaining members. room.member_removed itself already
  // reaches the target (Laravel's fanout targets user_id AND room_id), so
  // this only needs to notify the rest of the room the seat/roster changed.
  const announce = announcesLeave(
    getRoom?.(roomId)?.kind,
    () => livestreamHostOf?.(roomId) ?? null,
    targetUserId,
  );
  if (targetSockets.length > 0 && announce) {
    io.to(roomId).emit("room:userLeft", { userId: targetUserId });
  }

  logger.info(
    { roomId, targetUserId, locallyEjected: ejected },
    knownSockets ? "User left the Room for another one" : "User ejected from room via block fanout",
  );
}
