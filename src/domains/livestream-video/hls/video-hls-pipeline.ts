/** Pure builders for the packager of a Livestream Room: no IO, no mediasoup, no process. */
import type * as mediasoup from "mediasoup";
import { HLS_FILES } from "@src/domains/broadcast/hls-pipeline.js";

interface Rendition {
  name: string;
  width: number;
  height: number;
  videoKbps: number;
}

/** Highest first: a player starts on the first entry of the master playlist. */
export const RENDITIONS: readonly Rendition[] = [
  { name: "480p", width: 480, height: 854, videoKbps: 800 },
  { name: "360p", width: 360, height: 640, videoKbps: 400 },
];
export const AUDIO_VARIANT = "audio";
export const VARIANTS: readonly string[] = [...RENDITIONS.map((r) => r.name), AUDIO_VARIANT];

// Measured together against a real phone Host; changing one needs a new measurement.
export const SEGMENT_SEC = 1;
const FRAME_RATE = 30;
const PLAYLIST_SIZE = 6;
const AUDIO_KBPS = 96;
const X264_THREADS = 2;

/**
 * How long ffmpeg waits for a late RTP packet. Its default of 100 ms is about one round trip of a
 * bad Host Wi-Fi, so a packet mediasoup got back through a NACK came too late and broke the picture.
 */
const REORDER_WAIT_US = 500_000;

/**
 * Smallest sound gap filled with silence. With the default of 0.1 s the gaps of a quiet Host
 * (Opus DTX) closed up, and the next words played early.
 */
const AUDIO_GAP_PAD_SEC = 0.01;

export interface RtpLeg {
  /** ffmpeg reads RTP here and RTCP on `port + 1`. */
  port: number;
  payloadType: number;
  clockRate: number;
  channels?: number | undefined;
}

/** What the packager may be sent. */
export function packagerRtpCapabilities(
  router: mediasoup.types.RtpCapabilities,
): mediasoup.types.RtpCapabilities {
  return {
    codecs: (router.codecs ?? [])
      .filter((c) => /^(audio\/opus|video\/vp8)$/i.test(c.mimeType))
      .map((c) => ({
        ...c,
        // ffmpeg sends no congestion reports. With these on, mediasoup sprays bandwidth probes
        // at it, which ffmpeg counts as thousands of lost packets.
        rtcpFeedback: (c.rtcpFeedback ?? []).filter(
          ({ type }) => type !== "transport-cc" && type !== "goog-remb",
        ),
      })),
    headerExtensions: [],
  };
}

/** `audio: null` = the Host sends no sound; the packager then makes silence itself. */
export function buildPackagerSdp(video: RtpLeg, audio: RtpLeg | null): string {
  const lines = [
    "v=0",
    "o=- 0 0 IN IP4 127.0.0.1",
    "s=FlyLiveLivestream",
    "c=IN IP4 127.0.0.1",
    "t=0 0",
    `m=video ${video.port} RTP/AVP ${video.payloadType}`,
    `a=rtpmap:${video.payloadType} VP8/${video.clockRate}`,
    "a=recvonly",
  ];
  if (audio) {
    lines.push(
      `m=audio ${audio.port} RTP/AVP ${audio.payloadType}`,
      `a=rtpmap:${audio.payloadType} opus/${audio.clockRate}/${audio.channels ?? 2}`,
      "a=recvonly",
    );
  }
  return lines.join("\n") + "\n";
}

/**
 * One decode, one x264 encode per rendition, each muxed with its own AAC copy, plus a sound-only
 * variant. The fixed GOP of one segment makes every variant cut on the same frames.
 */
export function buildPackagerArgs(sdpPath: string, outDir: string, hasAudio: boolean): string[] {
  const gop = String(FRAME_RATE * SEGMENT_SEC);
  const videoSplits = RENDITIONS.map((_, i) => `[s${i}]`).join("");
  const scales = RENDITIONS.map((r, i) => `[s${i}]scale=${r.width}:${r.height}[v${i}]`);
  const audioSplits = VARIANTS.map((_, i) => `[a${i}]`).join("");
  const audioIn = hasAudio
    ? `[0:a]aresample=async=1:min_hard_comp=${AUDIO_GAP_PAD_SEC}:first_pts=0`
    : "[1:a]anull";

  return [
    "-hide_banner",
    "-loglevel", "warning",
    "-protocol_whitelist", "file,rtp,udp",
    "-fflags", "+genpts",
    "-max_delay", String(REORDER_WAIT_US),
    // A phone rescales its picture mid-stream. A rebuilt filter graph would restart
    // aresample at first_pts=0 and throw the sound back to the start.
    "-reinit_filter", "0",
    "-i", sdpPath,
    ...(hasAudio ? [] : ["-re", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]),
    // Two graphs on purpose: in one, a gap in the picture held the sound back, and ffmpeg then
    // read its sockets so slowly that the kernel dropped more picture packets.
    "-filter_complex",
    [`[0:v]fps=${FRAME_RATE},split=${RENDITIONS.length}${videoSplits}`, ...scales].join(";"),
    "-filter_complex", `${audioIn},asplit=${VARIANTS.length}${audioSplits}`,
    ...RENDITIONS.flatMap((_, i) => ["-map", `[v${i}]`, "-map", `[a${i}]`]),
    "-map", `[a${RENDITIONS.length}]`,
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-tune", "zerolatency",
    "-pix_fmt", "yuv420p",
    "-g", gop,
    "-keyint_min", gop,
    "-sc_threshold", "0",
    "-threads", String(X264_THREADS),
    ...RENDITIONS.flatMap((r, i) => [
      `-b:v:${i}`, `${r.videoKbps}k`,
      `-maxrate:v:${i}`, `${Math.round(r.videoKbps * 1.1)}k`,
      `-bufsize:v:${i}`, `${r.videoKbps}k`,
    ]),
    "-c:a", "aac",
    "-b:a", `${AUDIO_KBPS}k`,
    "-ar", "48000",
    "-ac", "2",
    "-f", "hls",
    "-hls_time", String(SEGMENT_SEC),
    "-hls_list_size", String(PLAYLIST_SIZE),
    // omit_endlist: a crash must not read as the end of the live; the stop writes ENDLIST itself.
    // temp_file: a playlist is never read half written.
    "-hls_flags",
    "delete_segments+independent_segments+omit_endlist+program_date_time+temp_file",
    "-hls_segment_type", "fmp4",
    "-hls_fmp4_init_filename", HLS_FILES.init,
    "-master_pl_name", HLS_FILES.master,
    "-var_stream_map",
    [
      ...RENDITIONS.map((r, i) => `v:${i},a:${i},name:${r.name}`),
      `a:${RENDITIONS.length},name:${AUDIO_VARIANT}`,
    ].join(" "),
    "-hls_segment_filename", `${outDir}/%v/${HLS_FILES.segmentTemplate}`,
    `${outDir}/%v/${HLS_FILES.media}`,
  ];
}

/** An empty media playlist that says the stream is over. */
export function buildEndedPlaylist(): string {
  return [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    `#EXT-X-TARGETDURATION:${SEGMENT_SEC}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-ENDLIST",
    "",
  ].join("\n");
}
