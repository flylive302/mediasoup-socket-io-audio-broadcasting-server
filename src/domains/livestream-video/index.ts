/**
 * Livestream Video Domain — camera video in allowlisted spike Rooms only, behind LIVESTREAM_VIDEO_ENABLED.
 * Video stays on the local instance; it never crosses the cascade.
 */
export { livestreamVideoHandler } from "./livestream-video.handler.js";
