import type * as mediasoup from "mediasoup";
import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";
import { logger } from "@src/infrastructure/logger.js";
import { videoProduceSchema, videoConsumeSchema } from "@src/socket/schemas.js";
import { createHandler } from "@src/shared/handler.utils.js";
import { Errors } from "@src/shared/errors.js";
import { isClosedTransportError } from "@src/shared/closed-transport-error.js";
import { gateVideoConsume, gateVideoProduce } from "./livestream-video.gates.js";
import {
  rememberGoLiveAllowed,
  refuseUnlessGoLiveAllowed,
  refuseUnlessHost,
} from "./livestream-host.gate.js";
import { produceVideo } from "./video-produce.execute.js";
import { livestreamEndHandler } from "./livestream-end.handler.js";
import { livestreamViewersHandler } from "./livestream-viewers.handler.js";
import { videoPauseHandler, videoResumeHandler } from "./video-pause.handler.js";
import { videoCloseProducerHandler } from "./video-close-producer.handler.js";
import { videoSetQualityHandler } from "./video-set-quality.handler.js";
import { defaultSpatialLayer, videoLayerCount } from "./livestream-quality.js";


const videoProduceHandler = createHandler(
  "video:produce",
  videoProduceSchema,
  async (payload, socket, context) => {
    const { roomId, transportId, rtpParameters } = payload;
    const userId: number = socket.data.user.id;

    // GATE
    const gate = gateVideoProduce(roomId, transportId, socket, context);
    if ("refused" in gate) return gate.refused;
    const notHost = await refuseUnlessHost(roomId, String(userId), context);
    if (notHost) return notHost;
    const noGoLive = await refuseUnlessGoLiveAllowed(roomId, socket, context);
    if (noGoLive) return noGoLive;

    // EXECUTE
    rememberGoLiveAllowed(socket, roomId);
    const produced = await produceVideo(
      gate.cluster,
      gate.transport,
      rtpParameters as mediasoup.types.RtpParameters,
      socket,
      context,
      roomId,
    );
    if ("refused" in produced) return produced.refused;
    // It can die during the last Seat check. Announced now, it would never be seen to close,
    // and a Host who is gone would count as back.
    if (produced.producer.closed) {
      produced.displaced?.close();
      return { success: false, error: Errors.TRANSPORT_NOT_FOUND };
    }
    // Local only and sender excluded: video never relays across instances.
    socket.local.to(roomId).emit("video:newProducer", newProducerPayload(produced.producer, socket));
    context.roomManager.livestreamHostAway.pictureStarted(roomId);
    // After the announce, so Viewers switch to the new picture before the old one's close lands.
    produced.displaced?.close();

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
    const hostLayers = videoLayerCount(gate.producer);
    let consumer: mediasoup.types.Consumer;
    try {
      consumer = await gate.cluster.consume(transportId, producerId, rtpCapabilities, undefined, {
        spatialLayer: defaultSpatialLayer(hostLayers),
      });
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
  socket.on("video:pause", videoPauseHandler(socket, context));
  socket.on("video:resume", videoResumeHandler(socket, context));
  socket.on("video:closeProducer", videoCloseProducerHandler(socket, context));
  socket.on("video:setQuality", videoSetQualityHandler(socket, context));
  socket.on("livestream:end", livestreamEndHandler(socket, context));
  socket.on("livestream:viewers", livestreamViewersHandler(socket, context));
};

function producerClosedPayload(producer: mediasoup.types.Producer, socket: Socket) {
  return { producerId: producer.id, userId: String(socket.data.user.id) };
}

function newProducerPayload(producer: mediasoup.types.Producer, socket: Socket) {
  return { ...producerClosedPayload(producer, socket), layers: videoLayerCount(producer) };
}

function reactOnVideoProducerClose(
  producer: mediasoup.types.Producer,
  socket: Socket,
  roomId: string,
): void {
  const event = producerClosedPayload(producer, socket);
  // observer "close", not "transportclose": only the observer fires on a bare producer.close().
  producer.observer.on("close", () => {
    socket.local.to(roomId).emit("video:producerClosed", event);
  });
}
