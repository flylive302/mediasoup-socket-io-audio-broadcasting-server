import type * as mediasoup from "mediasoup";
import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";
import type { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import { videoPauseSchema, videoResumeSchema } from "@src/socket/schemas.js";
import { createHandler, type HandlerResult } from "@src/shared/handler.utils.js";
import { Errors } from "@src/shared/errors.js";
import { isClosedTransportError } from "@src/shared/closed-transport-error.js";
import { refuseUnlessLivestreamRoom, type Refused } from "./livestream-video.gates.js";

const NO_PICTURE: HandlerResult = { success: false, error: Errors.PRODUCER_NOT_FOUND };

export const videoPauseHandler = createHandler(
  "video:pause",
  videoPauseSchema,
  async ({ roomId }, socket, context) => {
    // GATE
    const gate = gateOwnPicture(roomId, socket, context);
    if ("refused" in gate) return gate.refused;

    // EXECUTE
    const failed = await switchPicture(gate, socket, (producer) => producer.pause());
    if (failed) return failed;
    context.roomManager.livestreamHostAway.checkLost(roomId);

    return { success: true };
  },
);

export const videoResumeHandler = createHandler(
  "video:resume",
  videoResumeSchema,
  async ({ roomId }, socket, context) => {
    // GATE
    const gate = gateOwnPicture(roomId, socket, context);
    if ("refused" in gate) return gate.refused;

    // EXECUTE
    const failed = await switchPicture(gate, socket, (producer) => producer.resume());
    if (failed) return failed;
    context.roomManager.livestreamHostAway.checkBack(roomId);

    return { success: true };
  },
);

interface OwnPicture {
  cluster: RoomMediaCluster;
  producer: mediasoup.types.Producer;
}

// GATE — pure. Only the Host can have a picture, so owning one is the Host check. No flag
// check: a Host can still pause after the flag is flipped off mid-live.
function gateOwnPicture(
  roomId: string,
  socket: Socket,
  context: AppContext,
): Refused | OwnPicture {
  const gate = refuseUnlessLivestreamRoom(roomId, socket, context);
  if ("refused" in gate) return gate;
  const producer = gate.cluster.getVideoProducerOf(socket.data.user.id);
  return producer ? { cluster: gate.cluster, producer } : { refused: NO_PICTURE };
}

// EXECUTE
async function switchPicture(
  { cluster, producer }: OwnPicture,
  socket: Socket,
  run: (producer: mediasoup.types.Producer) => Promise<void>,
): Promise<HandlerResult | null> {
  try {
    await run(producer);
  } catch (err) {
    if (!isClosedTransportError(err)) throw err;
    return NO_PICTURE;
  }
  // The picture can close, or a newer one replace it, while the worker was busy.
  return cluster.getVideoProducerOf(socket.data.user.id) === producer ? null : NO_PICTURE;
}
