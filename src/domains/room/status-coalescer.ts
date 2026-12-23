/**
 * StatusCoalescer — collapse MSAB→Laravel Room status churn.
 *
 * Every membership change (join / leave / kick) previously fired its own
 * fire-and-forget `updateRoomStatus`. Under churn that (a) flooded the shared
 * internal rate limiter → 429-dropped status updates, and (b) was wasteful — only
 * the FINAL state in a burst matters. This buffers the latest status per Room and
 * flushes on a trailing-edge timer, so at most one update per Room per window
 * reaches Laravel.
 *
 * State transitions that must not be delayed use `flushNow` (Room close), which
 * also CANCELS any buffered participant update for that Room so a stale
 * `is_live:true` can never land after — and resurrect — a closed Room.
 *
 * The Laravel side applies updates idempotently (absolute is_live/count set), so
 * a coalesced or duplicated delivery is safe.
 */
import { config } from "@src/config/index.js";
import type { Logger } from "pino";
import type { LaravelClient } from "@src/integrations/laravelClient.js";
import type { RoomStatusUpdate } from "@src/integrations/types.js";

export function endedStatus(): RoomStatusUpdate {
  return {
    is_live: false,
    participant_count: 0,
    ended_at: new Date().toISOString(),
    hosting_region: null,
    hosting_ip: null,
    hosting_port: null,
  };
}

export class StatusCoalescer {
  /** roomId → latest pending status update (last write wins within a window). */
  private readonly pending = new Map<string, RoomStatusUpdate>();
  /** Every post still on its way → its Room. */
  private readonly sending = new Map<Promise<void>, string>();
  /** Rooms another box serves now: a status from this one would overwrite the new owner's. */
  private readonly muted = new Set<string>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly laravelClient: LaravelClient,
    private readonly logger: Logger,
    private readonly windowMs: number = config.ROOM_STATUS_COALESCE_WINDOW_MS,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flushAll(), this.windowMs);
    // Never keep the event loop (or tests) alive solely for the flush timer.
    this.timer.unref?.();
    this.logger.info({ windowMs: this.windowMs }, "Status coalescer started");
  }

  submit(roomId: string, status: RoomStatusUpdate): void {
    if (this.muted.has(roomId)) return;
    this.pending.set(roomId, status);
  }

  /**
   * Send a Room's status immediately, dropping any buffered entry for it first.
   * Used for transitions that must not wait for the window (Room close) — the
   * drop also cancels a stale buffered participant update so it can't resurrect
   * a closed Room on the next window tick.
   */
  async flushNow(roomId: string, status: RoomStatusUpdate): Promise<void> {
    if (this.muted.has(roomId)) return;
    this.pending.delete(roomId);
    await this.send(roomId, status);
  }

  /** Drop what is buffered for a Room and everything submitted until `unmute`. */
  mute(roomId: string): void {
    this.muted.add(roomId);
    this.pending.delete(roomId);
  }

  unmute(roomId: string): void {
    this.muted.delete(roomId);
  }

  /**
   * The one post that goes past a mute, for a Room this box gave away. Only when no box
   * owns it: it would end a Room that is live somewhere else.
   */
  postEnded(roomId: string): Promise<void> {
    return this.send(roomId, endedStatus());
  }

  /** Resolves once no post of this Room is on its way. Uncapped. */
  async whenSent(roomId: string): Promise<void> {
    await Promise.all([...this.sending].flatMap(([sent, id]) => (id === roomId ? [sent] : [])));
  }

  /** Number of Rooms with a buffered, unsent status (crash-shutdown drop accounting). */
  pendingCount(): number {
    return this.pending.size;
  }

  /** Drop any buffered entry for a Room without sending (close-cleanup belt). */
  forget(roomId: string): void {
    this.pending.delete(roomId);
  }

  private async flushAll(): Promise<void> {
    if (this.pending.size === 0) return;
    const batch = [...this.pending.entries()];
    this.pending.clear();
    await Promise.all(
      batch.map(([roomId, status]) => this.send(roomId, status)),
    );
  }

  private send(roomId: string, status: RoomStatusUpdate): Promise<void> {
    const sending = this.post(roomId, status).finally(() => this.sending.delete(sending));
    this.sending.set(sending, roomId);
    return sending;
  }

  private async post(roomId: string, status: RoomStatusUpdate): Promise<void> {
    try {
      await this.laravelClient.updateRoomStatus(roomId, status);
    } catch (err) {
      // REACT: a status flush is fire-and-forget — never throw from here.
      this.logger.error({ err, roomId }, "Coalesced room status flush failed");
    }
  }

  /**
   * Flush anything pending + stop the timer, then wait for every send still on its
   * way: one that lands after another box owns the Room would overwrite its status.
   */
  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flushAll();
    while (this.sending.size > 0) await Promise.all(this.sending.keys());
    this.logger.info("Status coalescer stopped");
  }
}
