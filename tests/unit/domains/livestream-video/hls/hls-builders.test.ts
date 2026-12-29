import { describe, expect, it, vi } from "vitest";
import {
  buildEndedPlaylist,
  buildPackagerArgs,
  buildPackagerSdp,
  packagerRtpCapabilities,
  VARIANTS,
} from "@src/domains/livestream-video/hls/video-hls-pipeline.js";
import { decideTier, type TierFacts } from "@src/domains/livestream-video/hls/playback.js";
import {
  KEYFRAME_RETRY_MS,
  KeyframeRequester,
} from "@src/domains/livestream-video/hls/keyframe-requester.js";

const VIDEO = { port: 5004, payloadType: 101, clockRate: 90000 };
const AUDIO = { port: 5006, payloadType: 100, clockRate: 48000, channels: 2 };

/** The value after a flag. */
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe("decideTier", () => {
  const facts: TierFacts = {
    isHost: false,
    isPrivate: false,
    hasWebrtcSocket: false,
    webrtcViewers: 300,
    webrtcViewerLimit: 300,
  };

  it.each<[string, Partial<TierFacts>, string]>([
    ["the last place", { webrtcViewers: 299 }, "webrtc"],
    ["one over", {}, "hls"],
    ["the Host", { isHost: true }, "webrtc"],
    ["a private Room", { isPrivate: true }, "webrtc"],
    ["a reconnect", { hasWebrtcSocket: true }, "webrtc"],
  ])("%s", (_name, change, tier) => {
    expect(decideTier({ ...facts, ...change })).toBe(tier);
  });
});

describe("the packager's SDP", () => {
  it("has one VP8 and one Opus line", () => {
    const sdp = buildPackagerSdp(VIDEO, AUDIO);

    expect(sdp).toContain("m=video 5004 RTP/AVP 101\na=rtpmap:101 VP8/90000\n");
    expect(sdp).toContain("m=audio 5006 RTP/AVP 100\na=rtpmap:100 opus/48000/2\n");
  });

  it("has no sound line when the Host sends none", () => {
    expect(buildPackagerSdp(VIDEO, null)).not.toContain("m=audio");
  });
});

describe("the packager's ffmpeg arguments", () => {
  const args = buildPackagerArgs("/w/input.sdp", "/w", true);

  it("480p, 360p and sound only, each picture with its own sound", () => {
    expect(VARIANTS).toEqual(["480p", "360p", "audio"]);
    expect(after(args, "-var_stream_map")).toBe("v:0,a:0,name:480p v:1,a:1,name:360p a:2,name:audio");
    expect(after(args, "-b:v:0")).toBe("800k");
    expect(after(args, "-b:v:1")).toBe("400k");
    expect(args.join(" ")).toContain("[s0]scale=480:854[v0];[s1]scale=360:640[v1]");
  });

  it("two encoder threads, and segments that all cut on the same frame", () => {
    expect(after(args, "-threads")).toBe("2");
    expect(after(args, "-g")).toBe("30");
    expect(after(args, "-keyint_min")).toBe("30");
    expect(after(args, "-sc_threshold")).toBe("0");
    expect(after(args, "-hls_time")).toBe("1");
  });

  it("stamps the time of day, and never ends the list by itself", () => {
    const flags = after(args, "-hls_flags")!.split("+");
    expect(flags).toContain("program_date_time");
    expect(flags).toContain("omit_endlist");
  });

  it("holds against a real phone Host: rescale, late packets, quiet mic", () => {
    expect(after(args, "-reinit_filter")).toBe("0");
    expect(after(args, "-max_delay")).toBe("500000");
    expect(args.join(" ")).toContain("aresample=async=1:min_hard_comp=0.01:first_pts=0");
    expect(args.filter((a) => a === "-filter_complex")).toHaveLength(2);
  });

  it("makes silence itself when the Host sends no sound", () => {
    const silent = buildPackagerArgs("/w/input.sdp", "/w", false);
    expect(silent).toContain("anullsrc=r=48000:cl=stereo");
    expect(args).not.toContain("anullsrc=r=48000:cl=stereo");
  });
});

it("the packager offers no bandwidth feedback, so nothing probes it", () => {
  const caps = packagerRtpCapabilities({
    codecs: [
      { kind: "audio", mimeType: "audio/opus", clockRate: 48000, channels: 2, rtcpFeedback: [{ type: "transport-cc" }] },
      {
        kind: "video",
        mimeType: "video/VP8",
        clockRate: 90000,
        rtcpFeedback: [{ type: "nack", parameter: "pli" }, { type: "goog-remb" }, { type: "transport-cc" }],
      },
      { kind: "video", mimeType: "video/rtx", clockRate: 90000 },
    ],
    headerExtensions: [{ kind: "video", uri: "urn:ietf:params:rtp-hdrext:sdes:mid", preferredId: 1 }],
  });

  expect(caps.codecs!.map((c) => c.mimeType)).toEqual(["audio/opus", "video/VP8"]);
  expect(caps.codecs!.flatMap((c) => c.rtcpFeedback)).toEqual([{ type: "nack", parameter: "pli" }]);
  expect(caps.headerExtensions).toEqual([]);
});

it("the ended playlist names no segment", () => {
  const lines = buildEndedPlaylist().trim().split("\n");
  expect(lines[0]).toBe("#EXTM3U");
  expect(lines.at(-1)).toBe("#EXT-X-ENDLIST");
  expect(lines.every((l) => l.startsWith("#"))).toBe(true);
});

describe("KeyframeRequester", () => {
  it("asks once when the picture breaks, then once a second until a keyframe went out", () => {
    const request = vi.fn();
    const requester = new KeyframeRequester(request);

    requester.retry(0);
    requester.onFfmpegOutput("some other warning", 0);
    expect(request).not.toHaveBeenCalled();

    requester.onFfmpegOutput("[vp8] RTP: missed 4 packets", 0);
    requester.onFfmpegOutput("Keyframe missing", 10);
    expect(request).toHaveBeenCalledTimes(1);
    requester.retry(KEYFRAME_RETRY_MS);
    expect(request).toHaveBeenCalledTimes(2);

    requester.onKeyframeSent();
    requester.retry(KEYFRAME_RETRY_MS * 5);
    expect(request).toHaveBeenCalledTimes(2);
  });
});
