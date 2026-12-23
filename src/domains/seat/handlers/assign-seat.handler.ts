import { seatAssignSchema } from "@src/socket/schemas.js";
import { createHandler } from "@src/shared/handler.utils.js";
import { refuseUnlessInRoom } from "@src/domains/seat/seat.room-gate.js";
import { refuseSeatingInLivestreamRoom } from "@src/domains/livestream-video/livestream-seat.gate.js";
import { broadcastToRoom } from "@src/shared/room-emit.js";
import { verifyRoomOwner } from "@src/domains/seat/seat.owner.js";
import { config } from "@src/config/index.js";
import { logger } from "@src/infrastructure/logger.js";
import { closeUserMic } from "@src/domains/media/close-user-mic.js";

export const assignSeatHandler = createHandler(
  "seat:assign",
  seatAssignSchema,
  async (payload, socket, context) => {
    const userId = String(socket.data.user.id);
    const { roomId, userId: targetUserId, seatIndex } = payload;

    // GATE
    const notInRoom = refuseUnlessInRoom(socket, roomId, "seat:assign");
    if (notInRoom) return notInRoom;

    const livestreamSeat = refuseSeatingInLivestreamRoom(roomId, context);
    if (livestreamSeat) return livestreamSeat;

    const ownership = await verifyRoomOwner(roomId, userId, context);
    if (!ownership.allowed) {
      return { success: false, error: ownership.error };
    }

    const targetUserIdStr = String(targetUserId);

    const roomState = await context.roomManager.state.get(roomId);
    const seatCount = roomState?.seatCount ?? config.DEFAULT_SEAT_COUNT;

    const result = await context.seatRepository.assignSeat(
      roomId,
      targetUserIdStr,
      seatIndex,
      seatCount,
    );

    if (!result.success) {
      return { success: false, error: result.error };
    }

    logger.info(
      {
        roomId,
        targetUserId,
        seatIndex,
        assignedBy: userId,
        clearedSeatIndices: result.clearedSeatIndices ?? [],
        displacedUserId: result.displacedUserId,
      },
      "User assigned to seat",
    );

    // Before seat:updated: a client drops a clear whose user no longer sits there,
    // and the displaced user's own app tears its mic down on this event.
    if (result.displacedUserId !== undefined) {
      const displacedUserId = Number(result.displacedUserId);
      broadcastToRoom(socket.nsp, roomId, "seat:cleared", {
        seatIndex,
        userId: displacedUserId,
      }, context.cascadeRelay);
      closeUserMic(roomId, displacedUserId, "seat-assign", context);
    }

    // When the assigned user is moved off other seats (a normal move, or
    // orphaned ghost slots from a reverse-index desync), broadcast the clear
    // for each so every client (owner + everyone else) drops the source slots.
    for (const clearedIndex of result.clearedSeatIndices ?? []) {
      broadcastToRoom(socket.nsp, roomId, "seat:cleared", {
        seatIndex: clearedIndex,
        userId: targetUserId,
      }, context.cascadeRelay);
    }

    // userId-only — frontend looks up user from participants (cascade-aware).
    // broadcastToRoom (includes sender): the assigning owner is in the room
    // and needs the same UI update everyone else gets.
    broadcastToRoom(socket.nsp, roomId, "seat:updated", {
      seatIndex,
      userId: targetUserId,
      isMuted: false,
    }, context.cascadeRelay);

    return { success: true };
  },
);
