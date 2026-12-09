import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";

export type DomainRegistration = (socket: Socket, ctx: AppContext) => void;

import { registerSeatHandlers } from "./seat/index.js";
import { roomHandler } from "./room/room.handler.js";
import { mediaHandler } from "./media/media.handler.js";
import { chatHandler } from "./chat/index.js";
import { userHandler } from "./user/user.handler.js";
import { audioPlayerHandler } from "./audio-player/index.js";
import { inboxTypingHandler } from "./inbox-typing/index.js";
import { presenceHandler } from "./presence/index.js";
import { luckyNumberHandler } from "./lucky-number/index.js";
import { videoPlayerHandler, videoPlayerLifecycle } from "./video-player/index.js";
import { livestreamVideoHandler } from "./livestream-video/index.js";

import { registerLifecycle } from "@src/shared/lifecycle.js";
import { audioPlayerLifecycle } from "./audio-player/audio-player.lifecycle.js";

/**
 * All registered domains - order may matter for initialization
 */
export const domains: DomainRegistration[] = [
  registerSeatHandlers,
  roomHandler,
  mediaHandler,
  chatHandler,
  userHandler,
  audioPlayerHandler,
  inboxTypingHandler,
  presenceHandler,
  luckyNumberHandler,
  videoPlayerHandler,
  livestreamVideoHandler,
] as const;

/**
 * Register lifecycle hooks for domains that need disconnect cleanup.
 * Called once at module load time.
 */
registerLifecycle(audioPlayerLifecycle);
registerLifecycle(videoPlayerLifecycle);

export function registerAllDomains(socket: Socket, ctx: AppContext): void {
  for (const register of domains) {
    register(socket, ctx);
  }
}
