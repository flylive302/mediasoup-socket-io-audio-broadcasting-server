import type { Socket } from "socket.io";
import { metrics } from "@src/infrastructure/metrics.js";
import { Errors } from "@src/shared/errors.js";
import type { HandlerResult } from "@src/shared/handler.utils.js";

/**
 * GATE: refuse a seat action from a socket that has not joined `roomId`.
 * Returns the refusal to send back, or null when the socket may proceed.
 */
export function refuseUnlessInRoom(
  socket: Socket,
  roomId: string,
  event: string,
): HandlerResult | null {
  if (socket.rooms.has(roomId)) return null;

  metrics.seatRoomGateRejections.inc({ event });
  return { success: false, error: Errors.NOT_IN_ROOM };
}
