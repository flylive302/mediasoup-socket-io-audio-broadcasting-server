import type * as mediasoup from "mediasoup";
import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";
import type { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import { findOwnedConsumer } from "@src/domains/media/consumer-ownership.js";
import type { HandlerResult } from "@src/shared/handler.utils.js";
import { config } from "@src/config/index.js";
import { Errors } from "@src/shared/errors.js";
import { videoLayerCount } from "./livestream-quality.js";

export type Refused = { refused: HandlerResult };

// GATE — pure, one local read. No local cluster reads as an Audio Room.
export function isLivestreamRoom(roomId: string, context: AppContext): boolean {
  return context.roomManager.getRoom(roomId)?.kind === "livestream";
}

// Pure. In a Livestream Room only the Host's leave goes to the Room: a Viewer's
// would cost every Viewer a message. `hostOf` is read only for a Livestream Room.
export function announcesLeave(
  kind: string | undefined,
  hostOf: () => string | null,
  userId: number,
): boolean {
  if (kind !== "livestream") return true;
  const hostUserId = hostOf();
  return hostUserId === null || hostUserId === String(userId);
}

// Pure. An HLS Viewer watches the delayed stream and must consume nothing, sound included.
export function isOnHlsTier(
  roomId: string,
  socketId: string,
  cluster: RoomMediaCluster,
  { livestreamHls }: AppContext,
): boolean {
  return cluster.kind === "livestream" && livestreamHls.isHlsViewer(roomId, socketId);
}

// GATE — pure: no emits, logs or metrics. No flag check, so a Host can still
// close their own picture after the flag is flipped off mid-live.
export function refuseUnlessLivestreamRoom(
  roomId: string,
  socket: Socket,
  context: AppContext,
): Refused | { cluster: RoomMediaCluster } {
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
  // The kind is fixed when the cluster is created, so it also covers a Room
  // created before the flag flip (audio-only routers).
  if (cluster.kind !== "livestream") {
    return { refused: { success: false, error: Errors.NOT_LIVESTREAM_ROOM } };
  }
  return { cluster };
}

// GATE — pure.
export function refuseLivestreamVideo(
  roomId: string,
  socket: Socket,
  context: AppContext,
): Refused | { cluster: RoomMediaCluster } {
  // Read per call and first, so a flag-off box answers before touching any room state.
  if (!config.LIVESTREAM_VIDEO_ENABLED) {
    return { refused: { success: false, error: Errors.LIVESTREAM_VIDEO_DISABLED } };
  }
  return refuseUnlessLivestreamRoom(roomId, socket, context);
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
): Refused | { cluster: RoomMediaCluster; producer: mediasoup.types.Producer } {
  const gate = refuseLivestreamVideo(roomId, socket, context);
  if ("refused" in gate) return gate;

  if (isOnHlsTier(roomId, socket.id, gate.cluster, context)) {
    return { refused: { success: false, error: Errors.CANNOT_CONSUME } };
  }

  // Keeps video:consume from becoming a second path onto audio producers.
  const producer = gate.cluster.isVideoProducer(producerId)
    ? gate.cluster.getProducer(producerId)
    : undefined;
  if (!producer || producer.closed) {
    return { refused: { success: false, error: Errors.CANNOT_CONSUME } };
  }
  if (!gate.cluster.canConsume(transportId, producerId, rtpCapabilities)) {
    return { refused: { success: false, error: Errors.CANNOT_CONSUME } };
  }
  return { cluster: gate.cluster, producer };
}

// GATE — pure. Every refusal past the Room checks reads as "not found", so a
// Viewer cannot probe which consumer ids exist.
export function gateVideoSetQuality(
  roomId: string,
  consumerId: string,
  socket: Socket,
  context: AppContext,
): Refused | { onHlsTier: true } | { consumer: mediasoup.types.Consumer; hostLayers: number } {
  const gate = refuseLivestreamVideo(roomId, socket, context);
  if ("refused" in gate) return gate;
  if (isOnHlsTier(roomId, socket.id, gate.cluster, context)) return { onHlsTier: true };

  const notFound: Refused = { refused: { success: false, error: Errors.CONSUMER_NOT_FOUND } };
  const consumer = findOwnedConsumer(gate.cluster, consumerId, socket, context);
  if (!consumer || consumer.kind !== "video") return notFound;

  const sourceProducerId = consumer.appData.sourceProducerId;
  const producer =
    typeof sourceProducerId === "string" && gate.cluster.isVideoProducer(sourceProducerId)
      ? gate.cluster.getProducer(sourceProducerId)
      : undefined;
  if (!producer || producer.closed) return notFound;
  return { consumer, hostLayers: videoLayerCount(producer) };
}
