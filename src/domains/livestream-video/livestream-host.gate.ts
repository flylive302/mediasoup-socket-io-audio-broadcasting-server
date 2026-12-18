import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";
import type { HandlerResult } from "@src/shared/handler.utils.js";
import { logger } from "@src/infrastructure/logger.js";
import { Errors } from "@src/shared/errors.js";
import { fetchRoomOwner } from "@src/domains/seat/seat.owner.js";
import { LARAVEL_LOOKUP_TIMEOUT_MS } from "@src/integrations/laravel/room-facts.js";
import { isLivestreamRoom } from "./livestream-video.gates.js";

const NOT_HOST: HandlerResult = { success: false, error: Errors.NOT_HOST };

// One Go Live lookup per Host session: the roomId this socket was allowed for.
// Weak, so a disconnected socket takes its entry with it.
const goLiveAllowedFor = new WeakMap<Socket, string>();

// EXECUTE — called by the handler once every GATE has passed.
export function rememberGoLiveAllowed(socket: Socket, roomId: string): void {
  goLiveAllowedFor.set(socket, roomId);
}

// GATE (async, read-only). Fails closed: the owner is Laravel-only.
export async function refuseUnlessOwner(
  roomId: string,
  userId: string,
  context: AppContext,
): Promise<HandlerResult | null> {
  let ownerId: string;
  try {
    ownerId = await fetchRoomOwner(roomId, context);
  } catch (err) {
    logger.warn({ err, roomId, userId }, "Livestream owner check failed — refusing");
    return { success: false, error: Errors.AUTH_CHECK_FAILED };
  }
  return ownerId === userId ? null : NOT_HOST;
}

// GATE (async, read-only). getUserSeat answers null on a Redis error too, which refuses.
async function refuseUnlessOnSeatZero(
  roomId: string,
  userId: string,
  context: AppContext,
): Promise<HandlerResult | null> {
  const seat = await context.seatRepository.getUserSeat(roomId, userId);
  return seat === 0 ? null : NOT_HOST;
}

// GATE (async, read-only)
export async function refuseUnlessHost(
  roomId: string,
  userId: string,
  context: AppContext,
): Promise<HandlerResult | null> {
  return (
    (await refuseUnlessOwner(roomId, userId, context)) ??
    (await refuseUnlessOnSeatZero(roomId, userId, context))
  );
}

// GATE (async, read-only): re-run after produce awaited, so a kick or seat-lock
// that landed meanwhile is caught. The owner cannot change; room and seat can.
export async function refuseUnlessStillSeatedHost(
  roomId: string,
  socket: Socket,
  context: AppContext,
): Promise<HandlerResult | null> {
  if (!socket.rooms.has(roomId)) return NOT_HOST;
  return refuseUnlessOnSeatZero(roomId, String(socket.data.user.id), context);
}

// GATE (async, read-only). An Audio Room pays one local read and nothing else.
export async function refuseLivestreamAudioProduce(
  roomId: string,
  userId: string,
  context: AppContext,
): Promise<HandlerResult | null> {
  if (!isLivestreamRoom(roomId, context)) return null;
  return refuseUnlessHost(roomId, userId, context);
}

// GATE (async, read-only). Only an allowed verdict is remembered (by the
// handler), so a refusal or a failed lookup is asked again on the next produce.
export async function refuseUnlessGoLiveAllowed(
  roomId: string,
  socket: Socket,
  context: AppContext,
): Promise<HandlerResult | null> {
  if (goLiveAllowedFor.get(socket) === roomId) return null;

  const userId = String(socket.data.user.id);
  try {
    const verdict = await context.laravelClient.getGoLiveVerdict(
      roomId,
      userId,
      LARAVEL_LOOKUP_TIMEOUT_MS,
    );
    return verdict.allowed ? null : { success: false, error: verdict.code };
  } catch (err) {
    // The message tells an old backend's 404 apart from a real outage.
    logger.warn(
      { err, roomId, userId, errorMessage: err instanceof Error ? err.message : String(err) },
      "Go Live lookup failed — refusing picture",
    );
    return { success: false, error: Errors.GO_LIVE_CHECK_FAILED };
  }
}
