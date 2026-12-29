import type * as mediasoup from "mediasoup";
import { videoSetQualitySchema } from "@src/socket/schemas.js";
import { createHandler } from "@src/shared/handler.utils.js";
import { Errors } from "@src/shared/errors.js";
import { isClosedTransportError } from "@src/shared/closed-transport-error.js";
import { logger } from "@src/infrastructure/logger.js";
import { config } from "@src/config/index.js";
import { RENDITIONS } from "./hls/video-hls-pipeline.js";
import { gateVideoSetQuality } from "./livestream-video.gates.js";
import { runInOrder, type ConsumerQualityState } from "./consumer-quality-state.js";
import {
  qualityCeilings,
  resolveQuality,
  spatialLayerFor,
  type AppliedQuality,
} from "./livestream-quality.js";

const HLS_PICTURES = RENDITIONS.length;

// Sound is never touched here: only this Viewer's own video consumer changes.
export const videoSetQualityHandler = createHandler(
  "video:setQuality",
  videoSetQualitySchema,
  async (payload, socket, context) => {
    const { roomId, consumerId, choice, network } = payload;

    // GATE
    const gate = gateVideoSetQuality(roomId, consumerId, socket, context);
    if ("refused" in gate) return gate.refused;
    // After the pure GATE, so a refused request costs no Redis round trip.
    const allowed = await context.rateLimiter.isAllowed(
      `video:setQuality:${socket.data.user.id}:${roomId}`,
      config.RATE_LIMIT_VIDEO_QUALITY_PER_WINDOW,
      config.RATE_LIMIT_VIDEO_QUALITY_WINDOW_SECONDS,
    );
    if (!allowed) return { success: false, error: Errors.RATE_LIMITED };

    // The player picks the rendition itself; the ack only says what this choice means.
    if ("onHlsTier" in gate) {
      const applied = resolveQuality(choice, network, qualityCeilings(), HLS_PICTURES);
      return { success: true, data: { applied } };
    }

    // EXECUTE
    const applied = resolveQuality(choice, network, qualityCeilings(), gate.hostLayers);
    try {
      await runInOrder(gate.consumer, (state) =>
        applyQuality(gate.consumer, state, applied, gate.hostLayers),
      );
    } catch (err) {
      // The Host's picture or the Viewer's transport closed after the GATE.
      if (!isClosedTransportError(err)) throw err;
      logger.info({ roomId, consumerId }, "video:setQuality raced a closed consumer — benign");
      return { success: false, error: Errors.CONSUMER_NOT_FOUND };
    }

    return { success: true, data: { applied } };
  },
);

// EXECUTE
async function applyQuality(
  consumer: mediasoup.types.Consumer,
  state: ConsumerQualityState,
  applied: AppliedQuality,
  hostLayers: number,
): Promise<void> {
  if (applied === "audio_only") {
    await consumer.pause();
    state.pausedForAudioOnly = true;
    return;
  }
  await consumer.setPreferredLayers({ spatialLayer: spatialLayerFor(applied, hostLayers) });
  if (state.pausedForAudioOnly) {
    await consumer.resume();
    state.pausedForAudioOnly = false;
  }
}
