import { seatLeaveSchema } from "@src/socket/schemas.js";
import { createHandler } from "@src/shared/handler.utils.js";
import { refuseUnlessInRoom } from "@src/domains/seat/seat.room-gate.js";
import { emitToRoom } from "@src/shared/room-emit.js";
import { logger } from "@src/infrastructure/logger.js";
import { reactError } from "@src/shared/react-error.js";
import { dropLuckyNumberPick } from "@src/domains/lucky-number/index.js";
import { closeUserMic } from "@src/domains/media/close-user-mic.js";

export const leaveSeatHandler = createHandler(
  "seat:leave",
  seatLeaveSchema,
  async (payload, socket, context) => {
    const userId = String(socket.data.user.id);
    const { roomId } = payload;

    // GATE
    const notInRoom = refuseUnlessInRoom(socket, roomId, "seat:leave");
    if (notInRoom) return notInRoom;

    const result = await context.seatRepository.leaveSeat(roomId, userId);

    if (!result.success) {
      return { success: false, error: result.error };
    }

    // leaveSeat clears EVERY seat the user held; clear them all on clients.
    const cleared = result.clearedSeatIndices ?? [result.seatIndex];
    logger.info({ roomId, userId, clearedSeatIndices: cleared }, "User left seat");

    for (const seatIndex of cleared) {
      emitToRoom(
        socket,
        roomId,
        "seat:cleared",
        { seatIndex, userId: socket.data.user.id },
        context.cascadeRelay,
      );
    }

    closeUserMic(roomId, socket.data.user.id, "seat-leave", context);

    // lucky-number/03: a vacated Seat can never win — drop the pick (REACT).
    void dropLuckyNumberPick(context.redis, roomId, userId);

    // Record room activity to prevent auto-close during seat actions
    context.autoCloseService
      .recordActivity(roomId)
      .catch((err) => reactError(err, { roomId, userId }, "Failed to record seat activity"));

    return { success: true };
  },
);
