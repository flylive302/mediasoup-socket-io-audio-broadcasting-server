import { videoCloseProducerSchema } from "@src/socket/schemas.js";
import { createHandler } from "@src/shared/handler.utils.js";
import { Errors } from "@src/shared/errors.js";
import { refuseUnlessLivestreamRoom } from "./livestream-video.gates.js";

export const videoCloseProducerHandler = createHandler(
  "video:closeProducer",
  videoCloseProducerSchema,
  async (payload, socket, context) => {
    const { roomId, producerId } = payload;
    const userId: number = socket.data.user.id;

    // GATE — no flag check: a Host can still close their own picture after the flag is flipped off.
    const gate = refuseUnlessLivestreamRoom(roomId, socket, context);
    if ("refused" in gate) return gate.refused;
    if (!gate.cluster.isVideoProducer(producerId)) {
      return { success: false, error: Errors.PRODUCER_NOT_FOUND };
    }
    if (gate.cluster.getVideoProducerIdOf(userId) !== producerId) {
      return { success: false, error: Errors.NOT_PRODUCER_OWNER };
    }

    // EXECUTE — the observer set at produce sends video:producerClosed.
    gate.cluster.closeVideoProducerOf(userId);

    return { success: true };
  },
);
