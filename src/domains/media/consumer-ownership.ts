import type * as mediasoup from "mediasoup";
import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";
import type { RoomMediaCluster } from "./roomMediaCluster.js";

// GATE — pure. Owned = on one of this socket's own transports; another socket
// of the same user is not. A consumer without a string `appData.transportId` is not owned.
export function findOwnedConsumer(
  cluster: RoomMediaCluster,
  consumerId: string,
  socket: Socket,
  context: AppContext,
): mediasoup.types.Consumer | undefined {
  const consumer = cluster.getConsumer(consumerId);
  if (!consumer || consumer.closed) return undefined;
  const transportId = consumer.appData.transportId;
  const ownTransports = context.clientManager.getClient(socket.id)?.transports;
  if (typeof transportId !== "string" || !ownTransports?.has(transportId)) return undefined;
  return consumer;
}
