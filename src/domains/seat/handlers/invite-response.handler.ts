import { seatInviteActionSchema } from "@src/socket/schemas.js";
import { createHandler } from "@src/shared/handler.utils.js";
import { refuseUnlessInRoom } from "@src/domains/seat/seat.room-gate.js";
import { refuseSeatingInLivestreamRoom } from "@src/domains/livestream-video/livestream-seat.gate.js";
import { config } from "@src/config/index.js";
import { logger } from "@src/infrastructure/logger.js";
import { Errors } from "@src/shared/errors.js";
import { broadcastToRoom } from "@src/shared/room-emit.js";


export const inviteAcceptHandler = createHandler(
  "seat:invite:accept",
  seatInviteActionSchema,
  async (payload, socket, context) => {
    const userId = String(socket.data.user.id);
    const { roomId } = payload;
    let { seatIndex } = payload;

    // GATE
    const notInRoom = refuseUnlessInRoom(socket, roomId, "seat:invite:accept");
    if (notInRoom) return notInRoom;

    const livestreamSeat = refuseSeatingInLivestreamRoom(roomId, context);
    if (livestreamSeat) return livestreamSeat;

    let invite;
    if (seatIndex !== undefined) {
      invite = await context.seatRepository.getInvite(roomId, seatIndex);
    } else {
      const found = await context.seatRepository.getInviteByUser(roomId, userId);
      if (found) {
        invite = found.invite;
        seatIndex = found.seatIndex;
      }
    }

    logger.info(
      {
        roomId,
        seatIndex,
        acceptingUserId: userId,
        inviteTargetUserId: invite?.targetUserId,
        hasInvite: !!invite,
      },
      "seat:invite:accept checking invite",
    );

    if (!invite || invite.targetUserId !== userId || seatIndex === undefined) {
      return { success: false, error: Errors.NO_INVITE };
    }

    // Delete the invite from Redis (no clearTimeout needed - Redis TTL handles expiry)
    await context.seatRepository.deleteInvite(roomId, seatIndex);

    broadcastToRoom(socket.nsp, roomId, "seat:invite:pending", {
      seatIndex,
      isPending: false,
    }, context.cascadeRelay);

    // Auto-unlock seat if locked (invited users bypass seat lock)
    // SEAT-002: unlockSeat now returns SeatActionResult — ignore errors (best-effort)
    const unlockResult = await context.seatRepository.unlockSeat(roomId, seatIndex);
    if (unlockResult.success) {
      broadcastToRoom(socket.nsp, roomId, "seat:locked", { seatIndex, isLocked: false }, context.cascadeRelay);
      logger.info({ roomId, seatIndex, userId }, "Seat auto-unlocked for invited user");
    }

    const roomState = await context.roomManager.state.get(roomId);
    const seatCount = roomState?.seatCount ?? config.DEFAULT_SEAT_COUNT;

    const result = await context.seatRepository.takeSeat(
      roomId,
      userId,
      seatIndex,
      seatCount,
    );

    if (!result.success) {
      return { success: false, error: result.error };
    }

    logger.info(
      { roomId, userId, seatIndex },
      "User accepted invite and took seat",
    );

    // userId-only — frontend looks up user from participants
    broadcastToRoom(socket.nsp, roomId, "seat:updated", {
      seatIndex,
      userId: socket.data.user.id,
      isMuted: false,
    }, context.cascadeRelay);

    return { success: true };
  },
);

export const inviteDeclineHandler = createHandler(
  "seat:invite:decline",
  seatInviteActionSchema,
  async (payload, socket, context) => {
    const userId = String(socket.data.user.id);
    const { roomId } = payload;
    let { seatIndex } = payload;

    // GATE
    const notInRoom = refuseUnlessInRoom(socket, roomId, "seat:invite:decline");
    if (notInRoom) return notInRoom;

    let invite;
    if (seatIndex !== undefined) {
      invite = await context.seatRepository.getInvite(roomId, seatIndex);
    } else {
      const found = await context.seatRepository.getInviteByUser(roomId, userId);
      if (found) {
        invite = found.invite;
        seatIndex = found.seatIndex;
      }
    }

    logger.info(
      {
        roomId,
        seatIndex,
        decliningUserId: userId,
        inviteTargetUserId: invite?.targetUserId,
        hasInvite: !!invite,
      },
      "seat:invite:decline checking invite",
    );

    if (!invite || invite.targetUserId !== userId || seatIndex === undefined) {
      return { success: false, error: Errors.NO_INVITE };
    }

    await context.seatRepository.deleteInvite(roomId, seatIndex);

    broadcastToRoom(socket.nsp, roomId, "seat:invite:pending", {
      seatIndex,
      isPending: false,
    }, context.cascadeRelay);

    logger.info({ roomId, userId, seatIndex }, "User declined seat invite");

    return { success: true };
  },
);