import { seatLockSchema } from "@src/socket/schemas.js";
import { createHandler } from "@src/shared/handler.utils.js";
import { refuseUnlessInRoom } from "@src/domains/seat/seat.room-gate.js";
import {
  verifyRoomManager,
  verifyRoomModerationTarget,
} from "@src/domains/seat/seat.owner.js";
import { logger } from "@src/infrastructure/logger.js";
import { broadcastToRoom } from "@src/shared/room-emit.js";
import { closeAllUserProducers } from "@src/shared/producer-cleanup.js";
import { releaseMusicPlayerForUser } from "@src/domains/audio-player/audio-player.handler.js";

import { dropLuckyNumberPick } from "@src/domains/lucky-number/index.js";
export const lockSeatHandler = createHandler(
  "seat:lock",
  seatLockSchema,
  async (payload, socket, context) => {
    const userId = String(socket.data.user.id);
    const { roomId, seatIndex } = payload;

    // GATE
    const notInRoom = refuseUnlessInRoom(socket, roomId, "seat:lock");
    if (notInRoom) return notInRoom;

    // Locking an OCCUPIED seat evicts whoever sits on it, so in that case lock
    // is a targeted action and a back door around remove-seat (owner-only):
    // without a rank check an admin could lock the room owner off the mic.
    // Locking an empty seat has no victim and stays on the permissive tier.
    //
    // The occupant is read a moment before `lockSeat` runs, so a user who takes
    // the seat inside that window is evicted without a rank check. The window is
    // milliseconds and the seat must be the exact one being locked; closing it
    // would mean holding the seat lock across two Laravel round-trips, which is
    // a worse trade.
    const occupant = await context.seatRepository.getSeatOccupant(
      roomId,
      seatIndex,
    );

    const authorization = occupant
      ? await verifyRoomModerationTarget(roomId, userId, occupant, context)
      : await verifyRoomManager(roomId, userId, context);

    if (!authorization.allowed) {
      return { success: false, error: authorization.error };
    }

    // SEAT-001 FIX: Lock is now fully atomic — no separate isSeatLocked pre-check
    const lockResult = await context.seatRepository.lockSeat(
      roomId,
      seatIndex,
    );

    if (!lockResult.success) {
      return { success: false, error: lockResult.error };
    }

    const kicked = lockResult.kicked;

    if (kicked) {
      broadcastToRoom(
        socket.nsp,
        roomId,
        "seat:cleared",
        { seatIndex, userId: Number(kicked) },
        context.cascadeRelay,
      );

      const kickedUserId = Number(kicked);

      // lucky-number/03: a kicked Seat can never win — drop the pick (REACT).
      void dropLuckyNumberPick(context.redis, roomId, String(kicked));

      // Server-side producer close — don't rely on frontend.
      // dj-talk-over/02: close EVERY producer the kicked user holds (mic
      // AND music) — a kicked-from-seat DJ's music must not keep flowing.
      const kickedClient = context.clientManager
        .getClientsInRoom(roomId)
        .find((c) => String(c.userId) === String(kicked));

      if (kickedClient) {
        const room = context.roomManager.getRoom(roomId);
        closeAllUserProducers(kickedClient, kickedUserId, roomId, room, {
          reason: "seat-lock",
        });
      }

      // release the room's music mutex + broadcast stop if
      // the kicked user held it — a no-op otherwise (kicking a non-DJ must
      // never touch the room's music).
      await releaseMusicPlayerForUser(
        context.redis,
        context.io,
        roomId,
        kickedUserId,
        context.cascadeRelay,
      );

      logger.info(
        { roomId, userId: kicked, seatIndex, lockedBy: userId },
        "User kicked from seat due to lock",
      );
    }

    logger.info({ roomId, seatIndex, lockedBy: userId }, "Seat locked");

    // Broadcast to all including sender
    broadcastToRoom(socket.nsp, roomId, "seat:locked", { seatIndex, isLocked: true }, context.cascadeRelay);

    return { success: true };
  },
);
