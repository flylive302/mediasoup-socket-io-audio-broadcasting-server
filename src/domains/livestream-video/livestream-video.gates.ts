import type * as mediasoup from "mediasoup";
import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";
import type { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import type { HandlerResult } from "@src/shared/handler.utils.js";
import { Errors } from "@src/shared/errors.js";
import { isLivestreamSpikeRoom } from "@src/domains/media/room-media-profile.js";

export type Refused = { refused: HandlerResult };

// GATE — pure: no emits, logs or metrics.
export function refuseLivestreamVideo(
  roomId: string,
  socket: Socket,
  context: AppContext,
): Refused | { cluster: RoomMediaCluster } {
  // First, so a flag-off box answers before touching any room state.
  if (!isLivestreamSpikeRoom(roomId)) {
    return { refused: { success: false, error: Errors.LIVESTREAM_VIDEO_DISABLED } };
  }
  if (!socket.rooms.has(roomId)) {
    return { refused: { success: false, error: Errors.NOT_IN_ROOM } };
  }
  // Video never crosses instances: an edge has no path to relay it.
  if (context.cascadeCoordinator?.isEdgeRoom(roomId)) {
    return { refused: { success: false, error: Errors.LIVESTREAM_VIDEO_DISABLED } };
  }
  const cluster = context.roomManager.getRoom(roomId);
  if (!cluster) {
    return { refused: { success: false, error: Errors.ROOM_NOT_FOUND } };
  }
  // A Room created before the flag flip has audio-only routers.
  if (!cluster.supportsVideo) {
    return { refused: { success: false, error: Errors.LIVESTREAM_VIDEO_DISABLED } };
  }
  return { cluster };
}

// GATE
export function gateVideoProduce(
  roomId: string,
  transportId: string,
  socket: Socket,
  context: AppContext,
): Refused | { cluster: RoomMediaCluster; transport: mediasoup.types.WebRtcTransport } {
  const gate = refuseLivestreamVideo(roomId, socket, context);
  if ("refused" in gate) return gate;

  const transport = gate.cluster.getTransport(transportId);
  if (!transport || transport.closed || transport.appData.isProducer !== true) {
    return { refused: { success: false, error: Errors.TRANSPORT_NOT_FOUND } };
  }
  return { cluster: gate.cluster, transport };
}

// GATE
export function gateVideoConsume(
  roomId: string,
  transportId: string,
  producerId: string,
  rtpCapabilities: mediasoup.types.RtpCapabilities,
  socket: Socket,
  context: AppContext,
): Refused | { cluster: RoomMediaCluster } {
  const gate = refuseLivestreamVideo(roomId, socket, context);
  if ("refused" in gate) return gate;

  // Keeps video:consume from becoming a second path onto audio producers.
  if (!gate.cluster.isVideoProducer(producerId)) {
    return { refused: { success: false, error: Errors.CANNOT_CONSUME } };
  }
  if (!gate.cluster.canConsume(transportId, producerId, rtpCapabilities)) {
    return { refused: { success: false, error: Errors.CANNOT_CONSUME } };
  }
  return gate;
}
