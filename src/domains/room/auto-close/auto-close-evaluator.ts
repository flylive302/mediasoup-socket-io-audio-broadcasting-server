/**
 * AutoCloseEvaluator — the pure decision core for room auto-close.
 *
 * No IO, no Redis, no sockets: feed it the facts, it returns close/keep.
 *
 * Rule: a Room is ALIVE while
 *     (interactive socket presence >= 1)  OR  (broadcast mode AND >= 1 Speaker)
 * It may be closed only when it is NOT alive AND the inactivity window has
 * elapsed AND real presence has been zero for at least the grace window (so a
 * transient zero between poll ticks — a reconnect in progress — never closes a
 * Room out from under a returning user).
 *
 * `mode`/`speakerCount` are inputs for forward-compatibility with the broadcast
 * tier; today the poller passes `interactive`/`0`.
 */
import type { RoomMode } from "../types.js";

// Re-exported for back-compat: `RoomMode` now lives in room/types.ts alongside
// RoomState.mode. Existing importers keep compiling.
export type { RoomMode };

export interface AutoCloseInput {
  /** Real Socket.IO presence in the owning region (`io.in(room).fetchSockets()`). */
  interactivePresent: number;
  /** Occupied Speaker seats — only consulted in broadcast mode. */
  speakerCount: number;
  mode: RoomMode;
  /** True when the `room:{id}:activity` key has expired (inactivity window elapsed). */
  activityExpired: boolean;
  /** Epoch ms when presence was first observed at zero, or null if not currently zero. */
  zeroSince: number | null;
  /** Current epoch ms. */
  now: number;
  graceMs: number;
}

export class AutoCloseEvaluator {
  shouldClose(input: AutoCloseInput): boolean {
    if (this.isAlive(input)) return false;
    if (!input.activityExpired) return false;
    if (input.zeroSince === null) return false;
    return input.now - input.zeroSince >= input.graceMs;
  }

  private isAlive(input: AutoCloseInput): boolean {
    if (input.interactivePresent >= 1) return true;
    return input.mode === "broadcast" && input.speakerCount >= 1;
  }
}
