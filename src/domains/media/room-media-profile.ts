import type * as mediasoup from "mediasoup";
import { config } from "@src/config/index.js";
import { mediasoupConfig } from "@src/config/mediasoup.js";

export interface RoomMediaProfile {
  readonly mediaCodecs: mediasoup.types.RtpCodecCapability[];
  readonly maxIncomingBitrate: number;
  readonly supportsVideo: boolean;
}

type LivestreamFlags = Pick<
  typeof config,
  "LIVESTREAM_VIDEO_ENABLED" | "LIVESTREAM_SPIKE_ROOM_IDS"
>;

// Same array reference as today, so an Audio Room's routers cannot drift.
export const AUDIO_ROOM_MEDIA_PROFILE: RoomMediaProfile = {
  mediaCodecs: mediasoupConfig.router.mediaCodecs,
  maxIncomingBitrate: mediasoupConfig.maxIncomingBitrate,
  supportsVideo: false,
};

// Built on call, not at import: many unit tests mock `mediasoupConfig` without
// the spike block, and every RouterManager import would then throw.
function livestreamSpikeMediaProfile(): RoomMediaProfile {
  return {
    mediaCodecs: [
      ...mediasoupConfig.router.mediaCodecs,
      ...mediasoupConfig.livestreamSpike.videoCodecs,
    ],
    maxIncomingBitrate: mediasoupConfig.livestreamSpike.maxIncomingBitrate,
    supportsVideo: true,
  };
}

// Only the env list marks a spike Room; no client field can.
export function isLivestreamSpikeRoom(
  roomId: string,
  flags: LivestreamFlags = config,
): boolean {
  return (
    flags.LIVESTREAM_VIDEO_ENABLED && flags.LIVESTREAM_SPIKE_ROOM_IDS.has(roomId)
  );
}

export function selectRoomMediaProfile(
  roomId: string,
  flags: LivestreamFlags = config,
): RoomMediaProfile {
  return isLivestreamSpikeRoom(roomId, flags)
    ? livestreamSpikeMediaProfile()
    : AUDIO_ROOM_MEDIA_PROFILE;
}
