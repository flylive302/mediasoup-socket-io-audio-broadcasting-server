/**
 * Gift transaction payload sent to Laravel backend
 * Per MSAB_PROTOCOL_REFERENCE.md Section 2
 *
 * lucky-burst-draw 08: burst-native — one row per send event (single or
 * multi-recipient), carrying the post-seat-filter accepted recipient list.
 * The legacy single-recipient socket event is normalized to a 1-element
 * array at enqueue time so exactly one row shape exists below the edge.
 */
export interface GiftTransaction {
  transaction_id: string;
  room_id?: number; // Numeric room ID (parsed from socket string)
  sender_id: number;
  recipient_ids: number[];
  gift_id: number; // Changed from string to number per protocol
  quantity: number;
  timestamp: number;
  sender_socket_id: string; // Used to notify sender of error, NOT sent to Laravel
  batch_id?: string | undefined; // Client burst batchId — echoed on gift:error so the FE keys its refund
}

/**
 * Laravel ran out of its per-request time budget before
 * this tap's group was opened. Nothing was booked for it. NOT terminal — the
 * buffer re-queues the tap whole (no gift:error, no ledger settle). Mirrors
 * `GiftBatchProcessor::CODE_RETRY`.
 */
export const GIFT_BATCH_RETRY_CODE = 5030;

/**
 * Absolute balance snapshot as the backend emits it — decimal STRINGS
 * (`balance.updated` payload minus `version`). The backend `balance_version`
 * that produced it travels BESIDE this object, never inside it (shared
 * contract fixture tests/fixtures/contracts/gift-balance-contract.json).
 */
export interface SenderBalanceFields {
  coins: string;
  diamonds: string;
  wealth_xp: string;
  charm_xp: string;
}

/**
 * Response from Laravel batch gift processing endpoint
 * Per MSAB_PROTOCOL_REFERENCE.md Section 2
 */
export interface BatchProcessingResult {
  processed_count: number; // Renamed from "processed" per protocol
  failed: Array<{
    transaction_id: string;
    code: number; // Error code (e.g., 4002) - per protocol
    reason: string; // Renamed from "error" per protocol
    sender_socket_id?: string; // Internal use for notifying sender
  }>;
  /**
   * per-group authoritative sender balance snapshots,
   * shaped exactly like the `balance.updated` event payload. Optional so a
   * not-yet-upgraded Laravel response stays valid.
   */
  processed?: Array<{
    transaction_ids: string[];
    sender_id: number;
    balance: SenderBalanceFields;
    /**
     * gift-authority-tick-fanout 06: backend `balance_version` for this
     * snapshot — a sibling of `balance`. Ticket 19: it was typed and read
     * inside `balance` from ticket 11 on, so the batch snapshot was never
     * applied; see batchSnapshot.ts.
     */
    version?: number;
    /** true when every id in the group was a replay of an earlier booking. */
    already_booked?: boolean;
  }>;
  /**
   * gift-authority-tick-fanout 19: one snapshot per sender whose group the
   * backend refused with a balance-suspect code (4002 / 5000), read in the
   * same query as `processed[]`; never carries booked ids. Optional so an
   * older backend stays valid — ticket 18's forceRefresh then covers it.
   */
  refused_senders?: Array<{
    sender_id: number;
    balance: SenderBalanceFields;
    version?: number;
  }>;
  /**
   * true when Laravel's `GIFT_LUCKY_INLINE` flag is
   * on and the batch commit inlined the lucky result below instead of
   * relying on the queued `lucky:*` relay via event-router.ts. The backend
   * env var is the single switch — MSAB carries no flag of its own and
   * simply reads this field when present.
   */
  lucky_inline?: boolean;
  /** See `lucky_inline` and `LuckyInlineEntry`. */
  lucky?: LuckyInlineEntry[];
}

/**
 * one lucky-draw outcome for one gift group in the
 * batch, carried inline in the HTTP response instead of arriving later via
 * the queued `lucky:*` Laravel events routed by event-router.ts. `sender` is
 * the exact payload the client already receives as `lucky:result` (kind
 * "result") or `lucky:no-draw` (kind "no-draw"); `room` is the exact
 * `lucky:room-result` payload, or null for a no-draw (nothing to show the
 * room).
 */
export interface LuckyInlineEntry {
  transaction_ids: string[];
  sender_id: number;
  room_id: number;
  kind: "result" | "no-draw";
  sender: Record<string, unknown> & LuckyTappedAt;
  room: (Record<string, unknown> & LuckyTappedAt) | null;
}

/**
 * `tapped_at` rides on the `lucky:result`,
 * `lucky:no-draw` and `lucky:room-result` payloads (inline `sender` / `room`
 * above and the queued relay alike). Epoch ms of the earliest tap's accept
 * time in the burst, minted by MSAB's own gift gate. ABSENT when Laravel does
 * not know it. MSAB passes it through to clients unchanged and only reads it
 * to observe `flylive_gift_lucky_result_latency_seconds` (luckyLatency.ts).
 */
export interface LuckyTappedAt {
  tapped_at?: number;
}

/**
 * Room status update payload sent to Laravel backend
 * Per MSAB_PROTOCOL_REFERENCE.md Section 4
 */
export interface RoomStatusUpdate {
  is_live: boolean;
  participant_count: number;
  started_at?: string; // ISO 8601 timestamp, optional
  ended_at?: string | null; // Renamed from "closed_at" per protocol
  hosting_region?: string | null; // AWS region hosting this room (e.g., "ap-south-1")
  hosting_ip?: string | null; // Public IP of the MSAB instance hosting this room
  hosting_port?: number | null; // HTTPS port of the MSAB instance (for internal API)
  mode?: "interactive" | "broadcast"; // interactive↔broadcast tier. Absent = "leave unchanged" on the Laravel side.
}

/**
 * Honest counts from one drain re-pin batch.
 * `unplaced` = rooms Laravel found no healthy target for (pin kept);
 * `remaining` = rooms still pinned to this instance after the batch.
 */
export interface RepinBatchResult {
  repinned: number;
  unplaced: number;
  remaining: number;
  held: number;
}

/**
 * What Laravel did with one named Room.
 * `moved` = it is pinned to another box now; `kept` = its pin is untouched;
 * `unsupported` = this Laravel cannot move one Room;
 * `failed` = no usable answer, so the pin may or may not have moved.
 */
export type RepinRoomAnswer = "moved" | "kept" | "unsupported" | "failed";

export interface CascadeInfo {
  hosting_region: string | null;
  hosting_ip: string | null;
  hosting_port: number | null;
  is_live: boolean;
}
