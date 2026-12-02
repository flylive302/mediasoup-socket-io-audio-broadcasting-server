/**
 * gift-authority-tick-fanout 14: capability handshake payload.
 *
 * Read fresh on every call
 * (never cached) so a runtime flip is reflected on the very next connect.
 */
import { giftBalanceAuthority, giftRoomTickMs } from "./flags.js";

export interface ServerCapabilities {
  /** Advertised only when GIFT_ROOM_TICK_MS > 0 — see roomTicker.ts. */
  giftBatch: boolean;
  /**
   * ticket 12: advertised only in `redis` mode — the gift:send ack then
   * carries `balance`/`seq` and balance pushes are spendable-rewritten.
   * Old bundles ignore it and keep today's behaviour.
   */
  ackBalance: boolean;
}

export function getServerCapabilities(): ServerCapabilities {
  return { giftBatch: giftRoomTickMs() > 0, ackBalance: giftBalanceAuthority() === "redis" };
}
