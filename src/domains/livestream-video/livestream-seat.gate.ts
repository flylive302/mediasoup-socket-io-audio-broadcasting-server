import type { AppContext } from "@src/context.js";
import type { HandlerResult } from "@src/shared/handler.utils.js";
import { Errors } from "@src/shared/errors.js";
import { refuseUnlessOwner } from "./livestream-host.gate.js";
import { isLivestreamRoom } from "./livestream-video.gates.js";

// GATE — pure. Only the Host sits in a Livestream Room, and only through seat:take.
export function refuseSeatingInLivestreamRoom(
  roomId: string,
  context: AppContext,
): HandlerResult | null {
  return isLivestreamRoom(roomId, context)
    ? { success: false, error: Errors.NOT_HOST }
    : null;
}

// GATE — in a Livestream Room only the owner may sit, and only on Seat 0.
export async function refuseLivestreamSeatTake(
  roomId: string,
  userId: string,
  seatIndex: number,
  context: AppContext,
): Promise<HandlerResult | null> {
  if (!isLivestreamRoom(roomId, context)) return null;

  if (seatIndex !== 0) return { success: false, error: Errors.NOT_HOST };

  return refuseUnlessOwner(roomId, userId, context);
}
