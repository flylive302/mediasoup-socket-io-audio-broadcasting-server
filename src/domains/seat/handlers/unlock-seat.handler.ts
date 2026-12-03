import { seatLockSchema } from "@src/socket/schemas.js";
import { createHandler } from "@src/shared/handler.utils.js";
import { refuseUnlessInRoom } from "@src/domains/seat/seat.room-gate.js";
import { verifyRoomManager } from "@src/domains/seat/seat.owner.js";
import { logger } from "@src/infrastructure/logger.js";
import { broadcastToRoom } from "@src/shared/room-emit.js";



export const unlockSeatHandler = createHandler(
  "seat:unlock",
  seatLockSchema,
  async (payload, socket, context) => {
    const userId = String(socket.data.user.id);
    const { roomId, seatIndex } = payload;

    // GATE
    const notInRoom = refuseUnlessInRoom(socket, roomId, "seat:unlock");
    if (notInRoom) return notInRoom;

    const authorization = await verifyRoomManager(roomId, userId, context);
    if (!authorization.allowed) {
      return { success: false, error: authorization.error };
    }

    // SEAT-002 FIX: Unlock is now fully atomic — no separate isSeatLocked pre-check
    const result = await context.seatRepository.unlockSeat(roomId, seatIndex);
    if (!result.success) {
      return { success: false, error: result.error };
    }

    logger.info({ roomId, seatIndex, unlockedBy: userId }, "Seat unlocked");

    // Broadcast to all including sender
    broadcastToRoom(socket.nsp, roomId, "seat:locked", { seatIndex, isLocked: false }, context.cascadeRelay);

    return { success: true };
  },
);
