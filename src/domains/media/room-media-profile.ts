import type * as mediasoup from "mediasoup";
import { config } from "@src/config/index.js";
import { mediasoupConfig } from "@src/config/mediasoup.js";
import type { RoomKind } from "@src/integrations/laravelClient.js";

export interface RoomMediaProfile {
  readonly kind: RoomKind;
  readonly mediaCodecs: mediasoup.types.RtpCodecCapability[];
  readonly maxIncomingBitrate: number;
  readonly supportsVideo: boolean;
}

// Same array reference as today, so an Audio Room's routers cannot drift.
export const AUDIO_ROOM_MEDIA_PROFILE: RoomMediaProfile = {
  kind: "audio",
  mediaCodecs: mediasoupConfig.router.mediaCodecs,
  maxIncomingBitrate: mediasoupConfig.maxIncomingBitrate,
  supportsVideo: false,
};

// Built on call, not at import: many unit tests mock `mediasoupConfig` without
// the livestreamSpike block, and every RouterManager import would then throw.
function livestreamMediaProfile(): RoomMediaProfile {
  return {
    kind: "livestream",
    mediaCodecs: [
      ...mediasoupConfig.router.mediaCodecs,
      ...mediasoupConfig.livestreamSpike.videoCodecs,
    ],
    maxIncomingBitrate: mediasoupConfig.livestreamSpike.maxIncomingBitrate,
    supportsVideo: true,
  };
}

// The kind comes from Laravel only; no client field can mark a Livestream Room.
export function selectRoomMediaProfile(
  kind: RoomKind,
  flags: Pick<typeof config, "LIVESTREAM_VIDEO_ENABLED"> = config,
): RoomMediaProfile {
  return flags.LIVESTREAM_VIDEO_ENABLED && kind === "livestream"
    ? livestreamMediaProfile()
    : AUDIO_ROOM_MEDIA_PROFILE;
}
