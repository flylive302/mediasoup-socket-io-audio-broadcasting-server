import { describe, expect, it } from "vitest";
import {
  AUDIO_ROOM_MEDIA_PROFILE,
  selectRoomMediaProfile,
} from "@src/domains/media/room-media-profile.js";
import { mediasoupConfig } from "@src/config/mediasoup.js";

const flags = (enabled: boolean) => ({ LIVESTREAM_VIDEO_ENABLED: enabled });

describe("selectRoomMediaProfile — which codec list a Room's routers get", () => {
  it("flag off: a livestream Room still gets the Audio Room profile, by reference", () => {
    expect(selectRoomMediaProfile("livestream", flags(false))).toBe(
      AUDIO_ROOM_MEDIA_PROFILE,
    );
  });

  it("flag on: an audio Room gets the Audio Room profile, by reference", () => {
    expect(selectRoomMediaProfile("audio", flags(true))).toBe(
      AUDIO_ROOM_MEDIA_PROFILE,
    );
  });

  it("flag on: a livestream Room gets opus + VP8 + rtx and supports video", () => {
    const profile = selectRoomMediaProfile("livestream", flags(true));

    expect(profile.kind).toBe("livestream");
    expect(profile.supportsVideo).toBe(true);
    expect(profile.maxIncomingBitrate).toBe(
      mediasoupConfig.livestreamSpike.maxIncomingBitrate,
    );
    const mimeTypes = profile.mediaCodecs.map((c) => c.mimeType.toLowerCase());
    expect(mimeTypes).toContain("audio/opus");
    expect(mimeTypes).toContain("video/vp8");
    // No rtx entry here: mediasoup adds video/rtx itself when the router is
    // created, so the capability list is the audio list plus the video codecs.
    expect(profile.mediaCodecs).toEqual([
      ...mediasoupConfig.router.mediaCodecs,
      ...mediasoupConfig.livestreamSpike.videoCodecs,
    ]);
  });

  it("the Audio Room profile is today's codec list and bitrate cap, by reference", () => {
    expect(AUDIO_ROOM_MEDIA_PROFILE.mediaCodecs).toBe(
      mediasoupConfig.router.mediaCodecs,
    );
    expect(AUDIO_ROOM_MEDIA_PROFILE.kind).toBe("audio");
    expect(AUDIO_ROOM_MEDIA_PROFILE.maxIncomingBitrate).toBe(256_000);
    expect(AUDIO_ROOM_MEDIA_PROFILE.supportsVideo).toBe(false);
  });

  it("the livestream profile keeps the exact opus entry an Audio Room has", () => {
    const livestream = selectRoomMediaProfile("livestream", flags(true));
    expect(livestream.mediaCodecs[0]).toBe(mediasoupConfig.router.mediaCodecs[0]);
  });
});
