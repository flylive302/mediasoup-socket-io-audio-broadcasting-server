import type * as mediasoup from "mediasoup";
import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";
import type { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import { logger } from "@src/infrastructure/logger.js";
import { videoProduceSchema, videoConsumeSchema } from "@src/socket/schemas.js";
import { createHandler } from "@src/shared/handler.utils.js";
import { Errors } from "@src/shared/errors.js";
import { isClosedTransportError } from "@src/shared/closed-transport-error.js";
import { gateVideoConsume, gateVideoProduce, type Refused } from "./livestream-video.gates.js";

const videoProduceHandler = createHandler(
  "video:produce",
  videoProduceSchema,
  async (payload, socket, context) => {
    const { roomId, transportId, rtpParameters } = payload;

    // GATE
    const gate = gateVideoProduce(roomId, transportId, socket, context);
    if ("refused" in gate) return gate.refused;

    // EXECUTE
    const produced = await produceVideo(
      gate.cluster,
      gate.transport,
      rtpParameters as mediasoup.types.RtpParameters,
      socket,
      roomId,
    );
    if ("refused" in produced) return produced.refused;
    // Local only and sender excluded: video never relays across instances.
    socket.local.to(roomId).emit("video:newProducer", videoProducerEvent(produced.producer, socket));

    // REACT
    reactOnVideoProducerClose(produced.producer, socket, roomId);

    return { success: true, data: { id: produced.producer.id } };
  },
);

const videoConsumeHandler = createHandler(
  "video:consume",
  videoConsumeSchema,
  async (payload, socket, context) => {
    const { roomId, transportId, producerId } = payload;
    const rtpCapabilities = payload.rtpCapabilities as mediasoup.types.RtpCapabilities;

    // GATE
    const gate = gateVideoConsume(roomId, transportId, producerId, rtpCapabilities, socket, context);
    if ("refused" in gate) return gate.refused;

    // EXECUTE — no ClientLeg: video must stay out of audio-quality sampling.
    let consumer: mediasoup.types.Consumer;
    try {
      consumer = await gate.cluster.consume(transportId, producerId, rtpCapabilities);
    } catch (err) {
      if (!isClosedTransportError(err)) throw err;
      logger.info({ roomId, transportId }, "video:consume raced a closed transport — benign");
      return { success: false, error: Errors.TRANSPORT_NOT_FOUND };
    }

    return {
      success: true,
      data: {
        id: consumer.id,
        producerId: consumer.producerId,
        kind: consumer.kind,
        rtpParameters: consumer.rtpParameters,
      },
    };
  },
);

export const livestreamVideoHandler = (socket: Socket, context: AppContext): void => {
  // Always registered; the flag is read inside the GATE so a flag-off client still gets an ack.
  socket.on("video:produce", videoProduceHandler(socket, context));
  socket.on("video:consume", videoConsumeHandler(socket, context));
};

async function produceVideo(
  cluster: RoomMediaCluster,
  transport: mediasoup.types.WebRtcTransport,
  rtpParameters: mediasoup.types.RtpParameters,
  socket: Socket,
  roomId: string,
): Promise<Refused | { producer: mediasoup.types.Producer }> {
  let producer: mediasoup.types.Producer;
  try {
    producer = await transport.produce({
      kind: "video",
      rtpParameters,
      appData: { userId: socket.data.user.id, livestreamVideo: true },
    });
  } catch (err) {
    if (!isClosedTransportError(err)) throw err;
    logger.info({ roomId, transportId: transport.id }, "video:produce raced a closed transport — benign");
    return { refused: { success: false, error: Errors.TRANSPORT_NOT_FOUND } };
  }

  try {
    await cluster.registerVideoProducer(producer);
  } catch (err) {
    logger.error(
      { err, roomId, producerId: producer.id },
      "video:produce failed — could not pipe producer to distribution routers",
    );
    producer.close();
    return { refused: { success: false, error: Errors.INTERNAL_ERROR } };
  }

  // The transport can die while piping awaits; the producer closes with it.
  if (producer.closed) {
    return { refused: { success: false, error: Errors.TRANSPORT_NOT_FOUND } };
  }
  return { producer };
}

function videoProducerEvent(producer: mediasoup.types.Producer, socket: Socket) {
  return { producerId: producer.id, userId: String(socket.data.user.id) };
}

function reactOnVideoProducerClose(
  producer: mediasoup.types.Producer,
  socket: Socket,
  roomId: string,
): void {
  const event = videoProducerEvent(producer, socket);
  // observer "close", not "transportclose": only the observer fires on a bare producer.close().
  producer.observer.on("close", () => {
    socket.local.to(roomId).emit("video:producerClosed", event);
  });
}
