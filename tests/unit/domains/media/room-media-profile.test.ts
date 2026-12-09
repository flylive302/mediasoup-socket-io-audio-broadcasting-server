import { describe, expect, it } from "vitest";
import {
  AUDIO_ROOM_MEDIA_PROFILE,
  isLivestreamSpikeRoom,
  selectRoomMediaProfile,
} from "@src/domains/media/room-media-profile.js";
import { mediasoupConfig } from "@src/config/mediasoup.js";

const flags = (enabled: boolean, ids: string[]) => ({
  LIVESTREAM_VIDEO_ENABLED: enabled,
  LIVESTREAM_SPIKE_ROOM_IDS: new Set(ids),
});

const mimeTypes = (roomId: string, f: ReturnType<typeof flags>) =>
  selectRoomMediaProfile(roomId, f).mediaCodecs.map((c) => c.mimeType);

describe("selectRoomMediaProfile — which codec list a Room's routers get", () => {
  it("flag off: a listed Room still gets the unchanged audio list", () => {
    expect(selectRoomMediaProfile("7", flags(false, ["7"]))).toBe(
      AUDIO_ROOM_MEDIA_PROFILE,
    );
    expect(mimeTypes("7", flags(false, ["7"]))).toEqual(["audio/opus"]);
  });

  it("flag on: a Room on the spike list gets opus + VP8 and nothing else", () => {
    expect(mimeTypes("7", flags(true, ["3", "7"]))).toEqual([
      "audio/opus",
      "video/VP8",
    ]);
    expect(selectRoomMediaProfile("7", flags(true, ["7"])).supportsVideo).toBe(true);
  });

  it("flag on: a Room not on the list is an Audio Room", () => {
    expect(selectRoomMediaProfile("8", flags(true, ["7"]))).toBe(
      AUDIO_ROOM_MEDIA_PROFILE,
    );
  });

  it("flag on, empty list: every Room is an Audio Room", () => {
    expect(selectRoomMediaProfile("7", flags(true, []))).toBe(
      AUDIO_ROOM_MEDIA_PROFILE,
    );
  });

  it("the Audio Room profile is today's codec list and bitrate cap, by reference", () => {
    expect(AUDIO_ROOM_MEDIA_PROFILE.mediaCodecs).toBe(
      mediasoupConfig.router.mediaCodecs,
    );
    expect(AUDIO_ROOM_MEDIA_PROFILE.maxIncomingBitrate).toBe(256_000);
    expect(AUDIO_ROOM_MEDIA_PROFILE.supportsVideo).toBe(false);
  });

  it("the spike profile keeps the exact opus entry an Audio Room has", () => {
    const spike = selectRoomMediaProfile("7", flags(true, ["7"]));
    expect(spike.mediaCodecs[0]).toBe(mediasoupConfig.router.mediaCodecs[0]);
  });
});

describe("isLivestreamSpikeRoom", () => {
  it("needs both the flag and the list", () => {
    expect(isLivestreamSpikeRoom("7", flags(true, ["7"]))).toBe(true);
    expect(isLivestreamSpikeRoom("7", flags(false, ["7"]))).toBe(false);
    expect(isLivestreamSpikeRoom("8", flags(true, ["7"]))).toBe(false);
  });
});
