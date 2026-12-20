import type * as mediasoup from "mediasoup";
import type { z } from "zod";
import { config } from "@src/config/index.js";
import type { videoSetQualitySchema } from "@src/socket/schemas.js";

// Picture-quality policy for Livestream Viewers (ADR 0072: at most two layers).

type SetQualityPayload = z.infer<typeof videoSetQualitySchema>;
export type QualityChoice = SetQualityPayload["choice"];
export type NetworkType = SetQualityPayload["network"];
export type AppliedQuality = Exclude<QualityChoice, "auto">;
export type PictureQuality = Exclude<AppliedQuality, "audio_only">;
export type QualityCeilings = { wifi: PictureQuality; cellular: PictureQuality };

export function qualityCeilings(): QualityCeilings {
  return {
    wifi: config.LIVESTREAM_QUALITY_CEILING_WIFI,
    cellular: config.LIVESTREAM_QUALITY_CEILING_CELLULAR,
  };
}

export function videoLayerCount(producer: mediasoup.types.Producer): number {
  return Math.max(1, producer.rtpParameters.encodings?.length ?? 1);
}

// `unknown` is treated as mobile data; a one-layer Host only has the one size,
// which reads as `high` whatever picture the Viewer asked for.
export function resolvePicture(
  choice: "auto" | PictureQuality,
  network: NetworkType,
  ceilings: QualityCeilings,
  hostLayers: number,
): PictureQuality {
  const picture = choice === "auto" ? ceilings[network === "wifi" ? "wifi" : "cellular"] : choice;
  return hostLayers <= 1 ? "high" : picture;
}

export function resolveQuality(
  choice: QualityChoice,
  network: NetworkType,
  ceilings: QualityCeilings,
  hostLayers: number,
): AppliedQuality {
  if (choice === "audio_only") return "audio_only";
  return resolvePicture(choice, network, ceilings, hostLayers);
}

// Simulcast encodings are listed lowest first, so the largest is the last index.
export function spatialLayerFor(picture: PictureQuality, hostLayers: number): number {
  return picture === "high" ? hostLayers - 1 : 0;
}

// An old frontend never sends `video:setQuality`, so its network is never known.
export function defaultSpatialLayer(hostLayers: number): number {
  return spatialLayerFor(resolvePicture("auto", "cellular", qualityCeilings(), hostLayers), hostLayers);
}
