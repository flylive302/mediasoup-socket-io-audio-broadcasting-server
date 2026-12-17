import { seatInviteSchema } from "@src/socket/schemas.js";
import { createHandler } from "@src/shared/handler.utils.js";
import { refuseUnlessInRoom } from "@src/domains/seat/seat.room-gate.js";
import { refuseSeatingInLivestreamRoom } from "@src/domains/livestream-video/livestream-seat.gate.js";
import { verifyRoomManager } from "@src/domains/seat/seat.owner.js";
import { logger } from "@src/infrastructure/logger.js";
import { Errors } from "@src/shared/errors.js";
import { broadcastToRoom } from "@src/shared/room-emit.js";


const INVITE_EXPIRY_SECONDS = 30;

export const inviteSeatHandler = createHandler(
  "seat:invite",
  seatInviteSchema,
  async (payload, socket, context) => {
    const userId = String(socket.data.user.id);
    const { roomId, userId: targetUserId, seatIndex } = payload;

    // GATE
    const notInRoom = refuseUnlessInRoom(socket, roomId, "seat:invite");
    if (notInRoom) return notInRoom;

    const livestreamSeat = refuseSeatingInLivestreamRoom(roomId, context);
    if (livestreamSeat) return livestreamSeat;

    if (String(targetUserId) === userId) {
      return { success: false, error: Errors.CANNOT_INVITE_SELF };
    }

    const authorization = await verifyRoomManager(roomId, userId, context);
    if (!authorization.allowed) {
      return { success: false, error: authorization.error };
    }

    const targetUserIdStr = String(targetUserId);

    const existingSeat = await context.seatRepository.getUserSeat(
      roomId,
      targetUserIdStr,
    );
    if (existingSeat !== null) {
      return { success: false, error: Errors.SEAT_TAKEN };
    }

    const seatData = await context.seatRepository.getSeatOccupant(roomId, seatIndex);
    if (seatData) {
      return { success: false, error: Errors.SEAT_OCCUPIED };
    }

    const existingInvite = await context.seatRepository.getInvite(
      roomId,
      seatIndex,
    );
    if (existingInvite) {
      return { success: false, error: Errors.INVITE_PENDING };
    }

    // Create invite with TTL in Redis (no setTimeout needed - Redis handles expiry)
    const success = await context.seatRepository.createInvite(
      roomId,
      seatIndex,
      targetUserIdStr,
      userId,
      INVITE_EXPIRY_SECONDS,
    );

    if (!success) {
      return { success: false, error: Errors.INVITE_CREATE_FAILED };
    }

    const expiresAt = Date.now() + INVITE_EXPIRY_SECONDS * 1000;

    logger.info(
      { roomId, targetUserId, seatIndex, invitedBy: userId },
      "User invited to seat",
    );

    // Broadcast pending status to room (so UI can show "Invited...")
    broadcastToRoom(socket.nsp, roomId, "seat:invite:pending", {
      seatIndex,
      isPending: true,
      invitedUserId: targetUserId,
    }, context.cascadeRelay);

    // userId-only — frontend looks up inviter from participants
    const inviteEvent = {
      seatIndex,
      invitedById: socket.data.user.id,
      expiresAt,
      targetUserId,
    };

    const targetSocketIds = await context.userSocketRepository.getSocketIds(
      Number(targetUserId),
    );

    if (targetSocketIds.length > 0) {
      for (const socketId of targetSocketIds) {
        context.io.to(socketId).emit("seat:invite:received", inviteEvent);
      }
      logger.info(
        { roomId, targetUserId, seatIndex, socketCount: targetSocketIds.length },
        "Sent seat invite to target user sockets",
      );
    } else {
      logger.warn(
        { roomId, targetUserId, seatIndex },
        "Target user has no active sockets - invite may not be received",
      );
    }

    return { success: true };
  },
);
