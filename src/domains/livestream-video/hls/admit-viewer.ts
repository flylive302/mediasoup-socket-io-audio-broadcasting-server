import type { AppContext } from "@src/context.js";
import { config } from "@src/config/index.js";
import { decideTier } from "./playback.js";

/** GATE — whether the tier places the Viewers of this Room on this box. Where not, a cap applies. */
export function tierPlacesViewers(
  roomId: string,
  { livestreamHls, cascadeCoordinator }: AppContext,
): boolean {
  return (
    livestreamHls.enabled &&
    !livestreamHls.isPrivate(roomId) &&
    !cascadeCoordinator?.isEdgeRoom(roomId)
  );
}

/**
 * EXECUTE — puts a joining socket on its tier. ⛔ No await between this and the `socket.join`
 * that follows: two joins in between would both take the last WebRTC place.
 */
export function admitViewer(
  roomId: string,
  socketId: string,
  userId: number,
  isPrivate: boolean,
  context: AppContext,
): void {
  // Asked again after the cap: the join awaited since, and the Room can be locked by now.
  if (!tierPlacesViewers(roomId, context)) return;
  const { io, roomManager, clientManager, livestreamHls } = context;
  const inRoom = io.sockets.adapter.rooms.get(roomId);
  // A repeated join of the same socket keeps its tier.
  if (inRoom?.has(socketId)) return;

  const hostUserId = roomManager.livestreamHostOf(roomId);
  const socketsOf = (id: number) =>
    clientManager.getSocketIdsByUserInRoom(id, roomId).filter((sid) => inRoom?.has(sid));
  const hostSockets = hostUserId === null ? 0 : socketsOf(Number(hostUserId)).length;

  const tier = decideTier({
    isHost: hostUserId === String(userId),
    isPrivate,
    hasWebrtcSocket: socketsOf(userId).some((sid) => !livestreamHls.isHlsViewer(roomId, sid)),
    webrtcViewers: (inRoom?.size ?? 0) - livestreamHls.viewerCount(roomId) - hostSockets,
    webrtcViewerLimit: config.LIVESTREAM_WEBRTC_VIEWER_LIMIT,
  });
  if (tier === "hls") livestreamHls.addViewer(roomId, socketId);
}
