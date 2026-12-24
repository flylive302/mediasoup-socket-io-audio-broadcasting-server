import type { AppContext } from "@src/context.js";
import { livestreamViewersSchema } from "@src/socket/schemas.js";
import { createHandler } from "@src/shared/handler.utils.js";
import { fetchSocketsSafe } from "@src/shared/fetch-sockets-safe.js";
import { Errors } from "@src/shared/errors.js";
import type { PublicUser } from "@src/shared/public-user.js";
import { logger } from "@src/infrastructure/logger.js";
import { config } from "@src/config/index.js";
import { refuseUnlessLivestreamRoom } from "./livestream-video.gates.js";
import { refuseUnlessHost } from "./livestream-host.gate.js";
import { viewerRows, viewersPage } from "./livestream-viewers.js";

export const livestreamViewersHandler = createHandler(
  "livestream:viewers",
  livestreamViewersSchema,
  async (payload, socket, context) => {
    const { roomId, cursor } = payload;
    const userId: number = socket.data.user.id;

    // GATE — no flag check: a Host can still moderate after the flag is flipped off mid-live.
    const gate = refuseUnlessLivestreamRoom(roomId, socket, context);
    if ("refused" in gate) return gate.refused;
    // Before the Host check: a failed owner lookup is not cached, so each retry would reach Laravel.
    const allowed = await context.rateLimiter.isAllowed(
      `livestream:viewers:${userId}:${roomId}`,
      config.RATE_LIMIT_LIVESTREAM_VIEWERS_PER_WINDOW,
      config.RATE_LIMIT_LIVESTREAM_VIEWERS_WINDOW_SECONDS,
    );
    if (!allowed) return { success: false, error: Errors.RATE_LIMITED };
    const notHost = await refuseUnlessHost(roomId, String(userId), context);
    if (notHost) return notHost;

    // EXECUTE
    const rows = await readViewers(roomId, userId, context);
    return { success: true, ...viewersPage(rows, cursor) };
  },
);

// EXECUTE (read-only)
async function readViewers(
  roomId: string,
  hostUserId: number,
  context: AppContext,
): Promise<PublicUser[]> {
  if (config.AFFINITY_ENABLED) {
    try {
      const local = viewerRows(await context.io.in(roomId).local.fetchSockets(), hostUserId);
      // Judged without the Host, whose own socket is always local, and before the cursor:
      // a last page is empty without the Room being empty here.
      if (local.length > 0) return local;
    } catch (err) {
      logger.warn({ err, roomId }, "livestream:viewers local read failed — using cross-fleet path");
    }
  }
  return viewerRows(await fetchSocketsSafe(context.io, roomId, logger), hostUserId);
}
