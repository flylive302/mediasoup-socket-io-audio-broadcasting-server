/**
 * Delegates to the shared performRoomLeave() teardown (also used by the
 * implicit room-switch path in room:join).
 */
import { createHandler, type HandlerResult } from "@src/shared/handler.utils.js";
import { leaveRoomSchema } from "@src/socket/schemas.js";
import { performRoomLeave } from "@src/domains/room/room-leave.js";
import { runRoomOp } from "@src/domains/room/room-op-queue.js";

export const leaveRoomHandler = createHandler(
  "room:leave",
  leaveRoomSchema,
  async (payload, socket, context): Promise<HandlerResult> => {
    await runRoomOp(socket, () => performRoomLeave(socket, context, payload.roomId));
    return { success: true };
  },
);
