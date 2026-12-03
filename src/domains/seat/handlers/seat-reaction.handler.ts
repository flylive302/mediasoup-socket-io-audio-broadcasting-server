/**
 * seat:reaction - Seated user plays a Seat Reaction (ADR 0015)
 *
 * GATE (pure-ish, no mutation): sender in room, sender occupies a Seat,
 * rate-limited ~1/1.5s.
 * EXECUTE: broadcast to the room INCLUDING sender — the sender renders from
 * the broadcast, no local echo.
 * No REACT stage — nothing persisted, nothing buffered.
 */
import { seatReactionSchema } from "@src/socket/schemas.js";
import { createHandler } from "@src/shared/handler.utils.js";
import { refuseUnlessInRoom } from "@src/domains/seat/seat.room-gate.js";
import { broadcastToRoom } from "@src/shared/room-emit.js";
import { config } from "@src/config/index.js";
import { logger } from "@src/infrastructure/logger.js";
import { Errors } from "@src/shared/errors.js";

export const seatReactionHandler = createHandler(
  "seat:reaction",
  seatReactionSchema,
  async (payload, socket, context) => {
    const userId = String(socket.data.user.id);
    const { roomId, code } = payload;

    // GATE
    const notInRoom = refuseUnlessInRoom(socket, roomId, "seat:reaction");
    if (notInRoom) return notInRoom;

    // GATE
    const seatIndex = await context.seatRepository.getUserSeat(roomId, userId);
    if (seatIndex === null) {
      return { success: false, error: Errors.NOT_SEATED };
    }

    // GATE
    const allowed = await context.rateLimiter.isAllowed(
      `seat:reaction:${userId}:${roomId}`,
      config.RATE_LIMIT_SEAT_REACTIONS_PER_WINDOW,
      config.RATE_LIMIT_SEAT_REACTIONS_WINDOW_SECONDS,
    );
    if (!allowed) {
      return { success: false, error: Errors.RATE_LIMITED };
    }

    // EXECUTE
    broadcastToRoom(
      socket.nsp,
      roomId,
      "seat:reaction",
      { userId: socket.data.user.id, code },
      context.cascadeRelay,
    );

    logger.debug({ roomId, userId, code }, "Seat reaction broadcast");

    return { success: true };
  },
);
