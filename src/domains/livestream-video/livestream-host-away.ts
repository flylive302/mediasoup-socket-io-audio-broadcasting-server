import type { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import { logger } from "@src/infrastructure/logger.js";
import { reactError } from "@src/shared/react-error.js";

/** After a failed ownership read or during a move: both may be over soon. */
export const EXPIRE_RETRY_MS = 5_000;

export interface HostMedia {
  /** Any open producer, sound or picture; a muted one counts. */
  sending: boolean;
  picture: "on" | "paused" | "off";
}

/** Null when either is unknown: this server does not serve the Room as a Livestream. */
export function hostMediaOf(
  cluster: RoomMediaCluster | undefined,
  hostUserId: string | null,
): HostMedia | null {
  if (!cluster || hostUserId === null) return null;
  const userId = Number(hostUserId);
  const producer = cluster.getVideoProducerOf(userId);
  return {
    sending: cluster.isSending(userId),
    picture: producer ? (producer.paused ? "paused" : "on") : "off",
  };
}

/** Epoch ms. */
export interface HostAwayWindow {
  since: number;
  endsAt: number;
}

export interface LivestreamHostStatus {
  hostLive: boolean;
  hostAway: HostAwayWindow | null;
}

export interface LivestreamHostAwayDeps {
  emit(
    roomId: string,
    event: "room:hostAway" | "room:hostBack",
    payload: { roomId: string } & Partial<HostAwayWindow>,
  ): void;
  hostMedia(roomId: string): HostMedia | null;
  isEdge(roomId: string): boolean;
  /** Must reject, never answer false, when the read fails. */
  isOwner(roomId: string): Promise<boolean>;
  /** The Room is on its way to another server, and that can still be called off. */
  isMovingAway(roomId: string): boolean;
  /** Keeps the first start; a later call for the same live changes nothing. */
  saveStart(roomId: string, startedAt: number): Promise<unknown>;
  /** Ends the Room for everyone. */
  closeRoom(roomId: string, reason: string): Promise<void>;
}

interface Away extends HostAwayWindow {
  timer: NodeJS.Timeout | null;
}

interface LiveEntry {
  started: boolean;
  away: Away | null;
}

/**
 * Whether the Host of each started live is away, and the timer that ends the live when they
 * stay away. No method throws or rejects: they run from timers and producer-close callbacks.
 */
export class LivestreamHostAway {
  private readonly rooms = new Map<string, LiveEntry>();

  constructor(
    private readonly deps: LivestreamHostAwayDeps,
    private readonly timeoutMs: number,
  ) {}

  /** `started`: the live began before this server had the Room, so the Host starts out away. */
  open(roomId: string, started: boolean): void {
    if (this.rooms.has(roomId)) return;
    this.rooms.set(roomId, { started, away: null });
    this.checkLost(roomId);
  }

  close(roomId: string): void {
    const entry = this.rooms.get(roomId);
    if (!entry) return;
    this.rooms.delete(roomId);
    if (entry.away?.timer) clearTimeout(entry.away.timer);
  }

  stopAll(): void {
    for (const roomId of [...this.rooms.keys()]) this.close(roomId);
  }

  statusOf(roomId: string): LivestreamHostStatus {
    const entry = this.rooms.get(roomId);
    const away = entry?.away;
    return {
      hostLive: entry?.started ?? false,
      hostAway: away ? { since: away.since, endsAt: away.endsAt } : null,
    };
  }

  /** After the Host's new picture was announced to the Room. */
  pictureStarted(roomId: string): void {
    const entry = this.rooms.get(roomId);
    if (!entry) return;
    entry.started = true;
    void this.saveStart(roomId);
    this.checkBack(roomId);
    // The new picture can already be paused by the Host's other connection.
    this.checkLost(roomId);
  }

  /** The Host paused, or a producer closed. Can only start an absence. */
  checkLost(roomId: string): void {
    const entry = this.rooms.get(roomId);
    if (!entry?.started || entry.away) return;
    this.quietly(roomId, () => {
      if (this.deps.isEdge(roomId)) return;
      const media = this.deps.hostMedia(roomId);
      if (!media || (media.sending && media.picture !== "paused")) return;

      const since = Date.now();
      const away: Away = { since, endsAt: since + this.timeoutMs, timer: null };
      entry.away = away;
      this.arm(roomId, away, this.timeoutMs);
      this.deps.emit(roomId, "room:hostAway", { roomId, since, endsAt: away.endsAt });
      logger.info({ roomId, picture: media.picture, sending: media.sending }, "Livestream Host is away");
    });
  }

  /** The Host resumed, or sent a new picture. Can only end an absence. */
  checkBack(roomId: string): void {
    const entry = this.rooms.get(roomId);
    const away = entry?.away;
    if (!entry || !away) return;
    this.quietly(roomId, () => {
      if (this.deps.hostMedia(roomId)?.picture !== "on") return;
      entry.away = null;
      if (away.timer) clearTimeout(away.timer);
      this.deps.emit(roomId, "room:hostBack", { roomId });
      logger.info({ roomId, awayMs: Date.now() - away.since }, "Livestream Host is back");
    });
  }

  private arm(roomId: string, away: Away, delayMs: number): void {
    away.timer = setTimeout(() => void this.expire(roomId, away), delayMs);
    away.timer.unref?.();
  }

  private async expire(roomId: string, away: Away): Promise<void> {
    const isStillAway = () => this.rooms.get(roomId)?.away === away;
    let owns: boolean;
    try {
      owns = await this.deps.isOwner(roomId);
    } catch (err) {
      this.report(roomId, err, "Livestream away timeout: ownership read failed — trying again");
      if (isStillAway()) this.arm(roomId, away, EXPIRE_RETRY_MS);
      return;
    }
    // The read took time: the Host may be back, or away anew with a window of its own.
    if (!isStillAway()) return;
    if (!owns) {
      // Closing would delete the new owner's claim, Seats and state. A claim that only
      // lapsed comes back with the heartbeat, so look again later.
      this.arm(roomId, away, this.timeoutMs);
      return;
    }
    // ⛔ No await from here to the close. A close during a move is only stored, and would be
    // carried out when the move is called off, even if the Host is back by then.
    if (this.deps.isMovingAway(roomId)) {
      this.arm(roomId, away, EXPIRE_RETRY_MS);
      return;
    }
    try {
      await this.deps.closeRoom(roomId, "host_away_timeout");
    } catch (err) {
      this.report(roomId, err, "Livestream away timeout: closing the Room failed");
    }
  }

  /** On every picture, so a write that was lost heals with the next one. */
  private async saveStart(roomId: string): Promise<void> {
    try {
      await this.deps.saveStart(roomId, Date.now());
    } catch (err) {
      this.report(roomId, err, "Saving the start of a live failed");
    }
  }

  private quietly(roomId: string, run: () => void): void {
    try {
      run();
    } catch (err) {
      this.report(roomId, err, "Livestream Host away check failed");
    }
  }

  private report(roomId: string, err: unknown, msg: string): void {
    try {
      reactError(err, { roomId }, msg);
    } catch {
      // A throwing logger must not turn a timer into a rejection.
    }
  }
}
