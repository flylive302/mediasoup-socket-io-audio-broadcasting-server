import { seatRemoveSchema } from "@src/socket/schemas.js";
import { createHandler } from "@src/shared/handler.utils.js";
import { refuseUnlessInRoom } from "@src/domains/seat/seat.room-gate.js";
import { emitToRoom } from "@src/shared/room-emit.js";
import { verifyRoomOwner } from "@src/domains/seat/seat.owner.js";
import { isVipAntiKickProtected } from "@src/domains/seat/vip.guard.js";
import { logger } from "@src/infrastructure/logger.js";
import { Errors } from "@src/shared/errors.js";
import { dropLuckyNumberPick } from "@src/domains/lucky-number/index.js";
import { closeUserMic } from "@src/domains/media/close-user-mic.js";

export const removeSeatHandler = createHandler(
  "seat:remove",
  seatRemoveSchema,
  async (payload, socket, context) => {
    const requesterId = String(socket.data.user.id);
    const { roomId, userId: targetUserId } = payload;

    // GATE
    const notInRoom = refuseUnlessInRoom(socket, roomId, "seat:remove");
    if (notInRoom) return notInRoom;

    const ownership = await verifyRoomOwner(roomId, requesterId, context);
    if (!ownership.allowed) {
      return { success: false, error: ownership.error };
    }

    const isProtected = await isVipAntiKickProtected(
      context.io,
      context.userSocketRepository,
      targetUserId,
    );
    if (isProtected) {
      logger.info(
        { roomId, targetUserId, requesterId },
        "VIP anti-kick: target user is protected",
      );
      return { success: false, error: Errors.VIP_PROTECTED };
    }

    const targetUserIdStr = String(targetUserId);
    const result = await context.seatRepository.removeSeat(roomId, targetUserIdStr);

    if (!result.success) {
      return { success: false, error: result.error };
    }

    // removeSeat (leaveSeat) clears EVERY seat the user held.
    const cleared = result.clearedSeatIndices ?? [result.seatIndex];
    logger.info(
      { roomId, targetUserId, clearedSeatIndices: cleared, removedBy: requesterId },
      "User removed from seat",
    );

    for (const seatIndex of cleared) {
      emitToRoom(
        socket,
        roomId,
        "seat:cleared",
        { seatIndex, userId: targetUserId, reason: "removed" },
        context.cascadeRelay,
      );
    }

    closeUserMic(roomId, targetUserId, "seat-remove", context);

    // lucky-number/03: a vacated Seat can never win — drop the pick (REACT).
    void dropLuckyNumberPick(context.redis, roomId, targetUserIdStr);

    return { success: true };
  },
);
