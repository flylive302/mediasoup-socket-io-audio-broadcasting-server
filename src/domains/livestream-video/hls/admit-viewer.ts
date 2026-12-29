import type { AppContext } from "@src/context.js";
import { config } from "@src/config/index.js";
import { decideTier } from "./playback.js";

/**
 * EXECUTE — puts a joining socket on its tier. ⛔ No await between this and the `socket.join`
 * that follows: two joins in between would both take the last WebRTC place.
 */
export function admitViewer(
  roomId: string,
  socketId: string,
  userId: number,
  isPrivate: boolean,
  { io, roomManager, clientManager, livestreamHls, cascadeCoordinator }: AppContext,
): void {
  if (!livestreamHls.enabled || cascadeCoordinator?.isEdgeRoom(roomId)) return;
  const inRoom = io.sockets.adapter.rooms.get(roomId);
  // A repeated join of the same socket keeps its tier.
  if (inRoom?.has(socketId)) return;

  const hostUserId = roomManager.livestreamHostOf(roomId);
  const socketsOf = (id: number) =>
    clientManager.getSocketIdsByUserInRoom(id, roomId).filter((sid) => inRoom?.has(sid));
  const hostSockets = hostUserId === null ? 0 : socketsOf(Number(hostUserId)).length;

  const tier = decideTier({
    isHost: hostUserId === String(userId),
    // The stored flag was read before a few awaits; the controller hears of a change at once.
    isPrivate: isPrivate || livestreamHls.isPrivate(roomId),
    hasWebrtcSocket: socketsOf(userId).some((sid) => !livestreamHls.isHlsViewer(roomId, sid)),
    webrtcViewers: (inRoom?.size ?? 0) - livestreamHls.viewerCount(roomId) - hostSockets,
    webrtcViewerLimit: config.LIVESTREAM_WEBRTC_VIEWER_LIMIT,
  });
  if (tier === "hls") livestreamHls.addViewer(roomId, socketId);
}
