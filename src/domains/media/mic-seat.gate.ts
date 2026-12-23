import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";
import type { HandlerResult } from "@src/shared/handler.utils.js";
import { logger } from "@src/infrastructure/logger.js";
import { metrics } from "@src/infrastructure/metrics.js";
import { seenRecently } from "@src/infrastructure/sentry/dedupe.js";
import { Errors } from "@src/shared/errors.js";
import { isLivestreamRoom } from "@src/domains/livestream-video/livestream-video.gates.js";

// GATE (async, read-only). Fails open: silencing a real speaker over a Redis
// blip is worse than one unseated mic. The path is client-driven, so the two
// warnings here are deduped per socket; readSeatHeld logs every Redis error.
export async function refuseMicWithoutSeat(
  roomId: string,
  source: "mic" | "music",
  socket: Socket,
  context: AppContext,
): Promise<HandlerResult | null> {
  if (source !== "mic") return null;
  if (isLivestreamRoom(roomId, context)) return null;
  // An edge's own Redis is not the authority on Seats.
  if (context.cascadeCoordinator?.isEdgeRoom(roomId)) return null;

  const userId = socket.data.user.id;
  const seatHeld = await context.seatRepository.readSeatHeld(roomId, String(userId));
  if (seatHeld === "held") return null;

  if (seatHeld === "unknown") {
    if (!seenRecently(`mic-seat-unread|${socket.id}`)) {
      logger.warn(
        { roomId, userId, socketId: socket.id },
        "Seats could not be read — allowing the mic",
      );
    }
    return null;
  }

  metrics.mediaSeatGateRejections.inc();
  if (!seenRecently(`mic-not-seated|${socket.id}`)) {
    logger.warn(
      { roomId, userId, socketId: socket.id },
      "Mic rejected — user holds no Seat",
    );
  }
  return { success: false, error: Errors.NOT_SEATED };
}
