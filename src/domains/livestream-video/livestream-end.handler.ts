import { livestreamEndSchema } from "@src/socket/schemas.js";
import { createHandler } from "@src/shared/handler.utils.js";
import { logger } from "@src/infrastructure/logger.js";
import { refuseUnlessLivestreamRoom } from "./livestream-video.gates.js";
import { refuseUnlessOwner } from "./livestream-host.gate.js";

export const livestreamEndHandler = createHandler(
  "livestream:end",
  livestreamEndSchema,
  async (payload, socket, context) => {
    const { roomId } = payload;
    const userId = String(socket.data.user.id);

    // GATE — no flag check: a Host must still be able to end after the flag is flipped off mid-live.
    const gate = refuseUnlessLivestreamRoom(roomId, socket, context);
    if ("refused" in gate) return gate.refused;

    const notOwner = await refuseUnlessOwner(roomId, userId, context);
    if (notOwner) return notOwner;

    // EXECUTE — closeRoom emits room:closed to every Viewer.
    await context.roomManager.closeRoom(roomId, "livestream_ended");
    logger.info({ roomId, userId }, "Host ended livestream");

    return { success: true };
  },
);
