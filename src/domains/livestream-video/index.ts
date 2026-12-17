/**
 * Livestream Video Domain — camera video in Livestream Rooms (Room kind from Laravel),
 * behind LIVESTREAM_VIDEO_ENABLED. Video stays on the local instance; it never crosses the cascade.
 */
export { livestreamVideoHandler } from "./livestream-video.handler.js";
