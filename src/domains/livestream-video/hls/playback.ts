import { z } from "zod";

export type PlaybackTier = "webrtc" | "hls";

/** How one Viewer gets the live. `hlsUrl` is null for WebRTC, and while no playlist is up. */
export interface LivestreamPlayback {
  tier: PlaybackTier;
  hlsUrl: string | null;
}

export const WEBRTC_PLAYBACK: Readonly<LivestreamPlayback> = { tier: "webrtc", hlsUrl: null };

/** All facts of this box: one box serves the whole Livestream Room. */
export interface TierFacts {
  isHost: boolean;
  isPrivate: boolean;
  /** Another socket of this user already watches on WebRTC: a reconnect, not one more Viewer. */
  hasWebrtcSocket: boolean;
  webrtcViewers: number;
  webrtcViewerLimit: number;
}

// GATE — pure.
export function decideTier(facts: TierFacts): PlaybackTier {
  if (facts.isHost || facts.isPrivate || facts.hasWebrtcSocket) return "webrtc";
  return facts.webrtcViewers < facts.webrtcViewerLimit ? "webrtc" : "hls";
}

/** Box to box over the Redis adapter, never to a client: a Room was locked or unlocked. */
export const ROOM_PRIVATE_CHANGED = "room:privateChanged";
export const roomPrivateChangedSchema = z.object({
  roomId: z.string().min(1),
  isPrivate: z.boolean(),
});
export type RoomPrivateChanged = z.infer<typeof roomPrivateChangedSchema>;
