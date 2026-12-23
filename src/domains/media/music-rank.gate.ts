import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";
import type { HandlerResult } from "@src/shared/handler.utils.js";
import { logger } from "@src/infrastructure/logger.js";
import { seenRecently } from "@src/infrastructure/sentry/dedupe.js";
import { recordRedisDegradation } from "@src/shared/redis-degradation.js";
import { isLivestreamRoom } from "@src/domains/livestream-video/livestream-video.gates.js";
import { musicPlayerKey } from "@src/domains/audio-player/audio-player.queue.js";
import { verifyRoomManager } from "@src/domains/seat/seat.owner.js";

// GATE (async, read-only). The DJ slot only ever allows, so a DJ who rebuilds
// while Laravel is down stays audible. ⛔ Never refuse on it: the app produces
// music before audioPlayer:play takes the slot.
export async function refuseMusicWithoutRank(
  roomId: string,
  source: "mic" | "music",
  socket: Socket,
  context: AppContext,
): Promise<HandlerResult | null> {
  if (source !== "music") return null;
  if (isLivestreamRoom(roomId, context)) return null;

  const userId = String(socket.data.user.id);
  if (await holdsDjSlot(roomId, userId, socket, context)) return null;

  const authorization = await verifyRoomManager(roomId, userId, context);
  if (authorization.allowed) return null;

  if (!seenRecently(`music-refused|${socket.id}`)) {
    logger.warn(
      { roomId, userId, socketId: socket.id, error: authorization.error },
      "Music rejected — user may not manage this Room",
    );
  }
  return { success: false, error: authorization.error };
}

async function holdsDjSlot(
  roomId: string,
  userId: string,
  socket: Socket,
  context: AppContext,
): Promise<boolean> {
  try {
    return (await context.redis.get(musicPlayerKey(roomId))) === userId;
  } catch (err) {
    recordRedisDegradation("music-slot", "read");
    if (!seenRecently(`music-slot-unread|${socket.id}`)) {
      logger.warn({ err, roomId, userId }, "DJ slot could not be read — checking the rank");
    }
    return false;
  }
}
