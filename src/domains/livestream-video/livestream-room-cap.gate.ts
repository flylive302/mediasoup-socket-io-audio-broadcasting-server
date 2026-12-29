import type { AppContext } from "@src/context.js";

export class RoomFullError extends Error {
  constructor(readonly cap: number) {
    super(`Livestream Room is full (cap ${cap})`);
  }
}

// GATE — pure, local reads only. Counts this box's sockets: one box serves the whole
// Livestream Room, and `participantCount` stays too high after a crash or a move, which
// would refuse Viewers coming back. The Host's socket is counted too, hence `<=`.
export function assertRoomHasPlace(
  roomId: string,
  userId: number,
  cap: number,
  { io, roomManager, clientManager }: AppContext,
): void {
  const socketsInRoom = io.sockets.adapter.rooms.get(roomId)?.size ?? 0;
  if (socketsInRoom <= cap) return;

  if (roomManager.livestreamHostOf(roomId) === String(userId)) return;
  if (clientManager.getSocketIdsByUserInRoom(userId, roomId).length > 0) return;
  throw new RoomFullError(cap);
}
