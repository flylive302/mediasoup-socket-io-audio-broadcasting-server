import type * as mediasoup from "mediasoup";
import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";
import { config } from "@src/config/index.js";
import type { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import { logger } from "@src/infrastructure/logger.js";
import { Errors } from "@src/shared/errors.js";
import { isClosedTransportError } from "@src/shared/closed-transport-error.js";
import type { Refused } from "./livestream-video.gates.js";
import { refuseUnlessStillSeatedHost } from "./livestream-host.gate.js";

export type Produced = {
  producer: mediasoup.types.Producer;
  displaced: mediasoup.types.Producer | undefined;
};

// EXECUTE
export async function produceVideo(
  cluster: RoomMediaCluster,
  transport: mediasoup.types.WebRtcTransport,
  rtpParameters: mediasoup.types.RtpParameters,
  socket: Socket,
  context: AppContext,
  roomId: string,
): Promise<Refused | Produced> {
  const userId: number = socket.data.user.id;
  let producer: mediasoup.types.Producer;
  try {
    producer = await transport.produce({
      kind: "video",
      rtpParameters,
      keyFrameRequestDelay: config.LIVESTREAM_KEYFRAME_REQUEST_DELAY_MS,
      appData: { userId, livestreamVideo: true },
    });
  } catch (err) {
    if (!isClosedTransportError(err)) throw err;
    logger.info({ roomId, transportId: transport.id }, "video:produce raced a closed transport — benign");
    return { refused: { success: false, error: Errors.TRANSPORT_NOT_FOUND } };
  }

  let displaced: mediasoup.types.Producer | undefined;
  try {
    displaced = await cluster.registerVideoProducer(producer, userId);
  } catch (err) {
    producer.close();
    if (isClosedTransportError(err)) {
      logger.info({ roomId, producerId: producer.id }, "video:produce pipe raced a closed transport — benign");
      return { refused: { success: false, error: Errors.TRANSPORT_NOT_FOUND } };
    }
    logger.error(
      { err, roomId, producerId: producer.id },
      "video:produce failed — could not pipe producer to distribution routers",
    );
    return { refused: { success: false, error: Errors.INTERNAL_ERROR } };
  }

  // The transport can die while piping awaits; the producer closes with it.
  if (producer.closed) {
    return { refused: { success: false, error: Errors.TRANSPORT_NOT_FOUND } };
  }
  // A kick or seat-lock that landed while produce and piping awaited found
  // nothing tracked to close; close both here instead.
  const notHost = await refuseUnlessStillSeatedHost(roomId, socket, context);
  if (notHost) {
    producer.close();
    displaced?.close();
    return { refused: notHost };
  }
  return { producer, displaced };
}
