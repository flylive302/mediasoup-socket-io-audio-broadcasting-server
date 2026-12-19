import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";
import type { User } from "@src/auth/types.js";
import { config } from "@src/config/index.js";
import { emitToRoom } from "@src/shared/room-emit.js";
import { reactError } from "@src/shared/react-error.js";
import { claimLivestreamEntry } from "./livestream-entry.redis.js";

export interface LivestreamEntry {
  roomId: string;
  userId: number;
  name: string;
  avatar: string | null;
  entryAnimationId: number | null;
  slidesId: number | null;
}

// GATE — pure. Null means nothing to play, or the joiner is the Host.
export function livestreamEntryOf(
  user: Pick<User, "id" | "name" | "avatar" | "entry_animation_id" | "slides_id">,
  roomId: string,
  hostUserId: string,
): LivestreamEntry | null {
  if (user.entry_animation_id === null && user.slides_id === null) return null;
  if (String(user.id) === hostUserId) return null;
  return {
    roomId,
    userId: user.id,
    name: user.name,
    avatar: user.avatar || null,
    entryAnimationId: user.entry_animation_id,
    slidesId: user.slides_id,
  };
}

// REACT — fire-and-forget: the join ack never waits on it and a Redis error
// only costs this one entry.
export function announceLivestreamEntry(
  socket: Socket,
  roomId: string,
  hostUserId: string,
  context: AppContext,
): void {
  const entry = livestreamEntryOf(socket.data.user, roomId, hostUserId);
  if (!entry) return;
  void sendIfClaimed(socket, entry, context).catch((err) =>
    reactError(
      err,
      { roomId, userId: entry.userId },
      "livestream:entry claim failed — entry not sent",
    ),
  );
}

async function sendIfClaimed(
  socket: Socket,
  entry: LivestreamEntry,
  context: AppContext,
): Promise<void> {
  const claim = await claimLivestreamEntry(
    context.redis,
    entry.roomId,
    entry.userId,
    config.LIVESTREAM_ENTRY_DEDUPE_TTL_SEC,
    config.LIVESTREAM_ENTRY_MAX_PER_SEC,
  );
  if (claim !== "send") return;
  emitToRoom(socket, entry.roomId, "livestream:entry", entry, context.cascadeRelay);
}
