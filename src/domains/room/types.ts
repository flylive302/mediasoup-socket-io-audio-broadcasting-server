export type RoomStatus = "ACTIVE";

/**
 * Audio-delivery tier a Room is currently in.
 *
 *  - `interactive` — every participant on the WebRTC SFU (small/normal Rooms).
 *  - `broadcast`   — the Room crossed the Listener threshold; passive Listeners
 *    move to the CDN broadcast tier. **At this slice both modes still use WebRTC
 *    (no HLS yet)** — `mode` is the plumbed contract 09/10 build on, plus
 *    telemetry. The flip is owned by `RoomModeController`.
 */
export type RoomMode = "interactive" | "broadcast";

/**
 * Who last established `seatCount`.
 *
 *  - `default` — placeholder from room creation; the FIRST join may replace it.
 *  - `client`  — set by the room-establishing first join. Locked to later joins.
 *  - `laravel` — set by the `room.updated` relay (or the seat-take authoritative
 *    refetch). The only post-creation writer.
 *
 * Legacy state keys written before this field existed deserialize as
 * `undefined` and are treated as LOCKED (their count was already established).
 */
export type SeatCountSource = "default" | "client" | "laravel";

export interface RoomState {
  id: string;
  status: RoomStatus;
  participantCount: number;
  seatCount: number; // Per-room seat count (default 15)
  seatCountSource?: SeatCountSource;
  mode: RoomMode; // interactive↔broadcast tier (default "interactive")
  /** A Livestream Room whose Host has sent a picture. Absent while still in the preview. */
  liveStartedAt?: number;
  /** Locked with a password in Laravel. Absent = not private. */
  isPrivate?: boolean;
  createdAt: number;
  lastActivityAt: number;
}
