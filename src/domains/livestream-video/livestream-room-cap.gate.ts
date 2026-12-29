import type { AppContext } from "@src/context.js";
import { config } from "@src/config/index.js";
import { tierPlacesViewers } from "./hls/admit-viewer.js";

export class RoomFullError extends Error {
  constructor(readonly cap: number) {
    super(`Livestream Room is full (cap ${cap})`);
  }
}

// GATE — pure, local reads only. Null = no cap: the HLS tier places the Viewers.
export function roomCapOf(
  roomId: string,
  isStoredPrivate: boolean,
  context: AppContext,
): number | null {
  // The stored flag can be older than the lock this box heard.
  if (isStoredPrivate || context.livestreamHls.isPrivate(roomId)) {
    return config.LIVESTREAM_PRIVATE_VIEWER_CAP;
  }
  return tierPlacesViewers(roomId, context) ? null : config.LIVESTREAM_WEBRTC_VIEWER_LIMIT;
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
