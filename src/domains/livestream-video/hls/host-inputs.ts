import type { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import type { LivestreamHostStatus } from "../livestream-host-away.js";
import type { HostInputs } from "./livestream-hls-controller.js";

/** A paused producer sends nothing, which would stall ffmpeg: it counts as absent. */
export function hostInputsOf(
  cluster: RoomMediaCluster | undefined,
  hostUserId: string | null,
  { hostAway }: LivestreamHostStatus,
): HostInputs | null {
  if (!cluster || hostUserId === null || hostAway) return null;
  const picture = cluster.getVideoProducerOf(Number(hostUserId));
  if (!picture || picture.paused) return null;

  const mic = cluster
    .getSourceProducers()
    .filter((p) => String(p.userId) === hostUserId && p.source === "mic")
    .map((p) => cluster.getProducer(p.producerId))
    .find((p) => p !== undefined && !p.closed && !p.paused);
  return { videoProducerId: picture.id, audioProducerId: mic?.id ?? null };
}
