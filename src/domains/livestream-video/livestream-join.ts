import type { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import type { LivestreamHostStatus } from "./livestream-host-away.js";
import type { LivestreamPlayback } from "./hls/playback.js";
import {
  qualityCeilings,
  videoLayerCount,
  type QualityCeilings,
} from "./livestream-quality.js";

export interface LivestreamJoinView extends LivestreamHostStatus {
  kind: "livestream";
  viewerCount: number;
  host: {
    userId: string;
    audioProducerId: string | null;
    videoProducerId: string | null;
  };
  quality: {
    // Encodings on the Host's picture; null while there is no picture.
    hostLayers: number | null;
    ceilings: QualityCeilings;
  };
  /** An HLS Viewer consumes nothing; `room:playbackChanged` follows when this changes. */
  playback: LivestreamPlayback;
}

// EXECUTE (read-only): cost depends on the Host's producers, never on the Viewer count.
export function livestreamJoinView(
  cluster: RoomMediaCluster,
  hostUserId: string | null,
  seats: ReadonlyArray<{ seatIndex: number; userId: number }>,
  participantCount: number | null,
  hostStatus: LivestreamHostStatus,
): Omit<LivestreamJoinView, "playback"> {
  // The registry forgets the Host only while the Room is closing; room:closed follows.
  const seatZero = seats.find((s) => s.seatIndex === 0);
  const userId =
    hostUserId ?? (seatZero ? String(seatZero.userId) : "");

  const audioProducerId =
    cluster
      .getSourceProducers()
      .find((p) => String(p.userId) === userId && p.source === "mic")
      ?.producerId ?? null;
  const videoProducerId =
    userId === "" ? null : cluster.getVideoProducerIdOf(Number(userId));
  const videoProducer =
    videoProducerId === null ? undefined : cluster.getProducer(videoProducerId);

  return {
    kind: "livestream",
    viewerCount: participantCount ?? 0,
    host: { userId, audioProducerId, videoProducerId },
    ...hostStatus,
    quality: {
      hostLayers: videoProducer ? videoLayerCount(videoProducer) : null,
      ceilings: qualityCeilings(),
    },
  };
}
