export { registerSeatHandlers } from "./seat.handler.js";

export type {
  SeatData,
  SeatAssignment,
  PendingInvite,
  SeatActionResult,
} from "./seat.types.js";

export { setRoomOwner, clearRoomOwner, verifyRoomOwner } from "./seat.owner.js";

export { SeatRepository } from "./seat.repository.js";
