import type { AppContext } from "@src/context.js";
import type { ClientData, ClientManager } from "@src/client/clientManager.js";
import type { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import { logger } from "@src/infrastructure/logger.js";
import { closeTrackedProducer } from "@src/shared/producer-cleanup.js";
import { reactError } from "@src/shared/react-error.js";
import { broadcastToRoom } from "@src/shared/room-emit.js";

/** A user can be in one Room from several devices; only this instance's are known. */
export function clientsOfUserInRoom(
  clientManager: Pick<ClientManager, "getClientsInRoom">,
  roomId: string,
  userId: number | string,
): ClientData[] {
  return clientManager
    .getClientsInRoom(roomId)
    .filter((client) => String(client.userId) === String(userId));
}

// Audio Rooms only, never the user's music: a DJ needs no Seat.
// ⛔ No await between the Seat clear and this call: Redis answers in order, so a
// mic from a later take cannot be here yet; one await later it can.
export function closeUserMic(
  roomId: string,
  userId: number,
  reason: string,
  context: AppContext,
): void {
  const room = context.roomManager.getRoom(roomId);
  // The Host's app sends seat:leave when it ends a live.
  if (!room || room.kind === "livestream") return;

  const closedIds = [
    ...closeTrackedMics(room, roomId, userId, reason, context),
    ...closeUntrackedMics(room, roomId, userId, reason),
  ];
  if (closedIds.length > 0) announceProducersClosed(closedIds, roomId, userId, context);
}

// EXECUTE
function closeTrackedMics(
  room: RoomMediaCluster,
  roomId: string,
  userId: number,
  reason: string,
  context: AppContext,
): string[] {
  return clientsOfUserInRoom(context.clientManager, roomId, userId)
    .filter((client) => {
      // A mic the Room does not know yet cannot be closed here; audio:produce
      // reads the Seat again and closes it. Until then it stays tracked.
      const micId = client.producers.get("mic");
      return micId !== undefined && room.getProducer(micId) !== undefined;
    })
    .map((client) => closeTrackedProducer(client, "mic", userId, roomId, room, { reason }))
    .filter((id) => id !== null);
}

// EXECUTE — a client that joins its current Room again is emptied, not closed.
function closeUntrackedMics(
  room: RoomMediaCluster,
  roomId: string,
  userId: number,
  reason: string,
): string[] {
  return room.openMicsOf(userId).map((producer) => {
    producer.close();
    logger.info(
      { reason, roomId, userId, source: "mic", producerId: producer.id },
      "Untracked mic closed on removal",
    );
    return producer.id;
  });
}

// REACT — `producer.close()` never fires `transportclose`, so what
// reactOnProducerClose does for a dead transport is done here.
export function announceProducersClosed(
  producerIds: string[],
  roomId: string,
  userId: number,
  context: AppContext,
): void {
  const { cascadeCoordinator } = context;
  for (const producerId of producerIds) {
    // Sender included: an owner who removes a speaker is listening to them too.
    broadcastToRoom(
      context.io,
      roomId,
      "audio:producerClosed",
      { producerId, userId },
      context.cascadeRelay,
    );

    if (cascadeCoordinator?.isEdgeRoom(roomId)) {
      cascadeCoordinator
        .closeReversePipe(roomId, producerId)
        .catch((err) =>
          reactError(err, { roomId, edgeProducerId: producerId }, "closeReversePipe failed"),
        );
    }
  }
  context.broadcastController.onSpeakerChange(roomId);
}
