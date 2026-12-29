import type { Logger } from "pino";
import { z } from "zod";
import { config } from "@src/config/index.js";
import { VERSION_TTL_SECONDS } from "@src/infrastructure/event-ordering.js";
import { reactError } from "@src/shared/react-error.js";
import { roomPrivateChangedSchema } from "./playback.js";

/** The private flag of a Room in Redis, with the time on the Laravel event that set it. */
export interface StoredLock {
  isPrivate: boolean;
  versionMs: number | null;
}

/** The last lock this box was told of, and when it was told. */
export interface HeardLock {
  versionMs: number | null;
  atMs: number;
}

/** Rejects when it cannot be known. */
export type IsStoredPrivate = (roomId: string, heard: HeardLock | null) => Promise<boolean>;

// GATE — pure.
function provesUnlock(
  stored: StoredLock,
  heard: HeardLock | null,
  nowMs: number,
  recheckMs: number,
): boolean {
  if (stored.isPrivate) return false;
  if (heard === null) return true;
  if (heard.versionMs !== null && stored.versionMs !== heard.versionMs) {
    return stored.versionMs !== null && stored.versionMs > heard.versionMs;
  }
  // Laravel's times are whole seconds, so equal ones prove nothing. A failed write of the lock
  // is tried again at least once a period: after two without one, the public flag is the newer.
  return nowMs - heard.atMs >= 2 * recheckMs;
}

/** A lock that was heard counts until the stored flag is proven not to be older. */
export function storedPrivateReader(
  read: (roomId: string) => Promise<StoredLock | null>,
): IsStoredPrivate {
  return async (roomId, heard) => {
    const stored = await read(roomId);
    if (!stored) throw new Error("The Room has no stored state");
    return !provesUnlock(stored, heard, Date.now(), config.LIVESTREAM_HLS_LOCK_RECHECK_MS);
  };
}

interface RoomLock {
  isPrivate: boolean;
  /** Null while public, and when only the stored flag said private. */
  heard: HeardLock | null;
  streaming: boolean;
  /** How often the lock changed: tells an answer that was overtaken while it was read. */
  changes: number;
  timer: NodeJS.Timeout | null;
}

/** "overtaken" = a lock or unlock was heard, or the Room closed, during the read. */
export type SyncResult = "private" | "public" | "overtaken" | "failed";

/**
 * Which Rooms of this box are private. A lock message can be lost, so a Room that streams or
 * is held private is compared with its stored flag once per period.
 */
export class RoomLocks {
  private readonly rooms = new Map<string, RoomLock>();

  constructor(
    private readonly deps: { isStoredPrivate: IsStoredPrivate; logger: Logger },
    private readonly onChanged: (roomId: string) => void,
  ) {}

  isPrivate(roomId: string): boolean {
    return this.rooms.get(roomId)?.isPrivate ?? false;
  }

  hear(roomId: string, isPrivate: boolean, versionMs: number | null): void {
    const lock = this.lockOf(roomId);
    const known = lock.heard?.versionMs ?? null;
    // Messages of two boxes can arrive in the wrong order.
    if (versionMs !== null && known !== null && versionMs < known) return;
    this.change(roomId, lock, isPrivate, isPrivate ? { versionMs, atMs: Date.now() } : null);
  }

  setStreaming(roomId: string, streaming: boolean): void {
    const lock = streaming ? this.lockOf(roomId) : this.rooms.get(roomId);
    if (!lock) return;
    lock.streaming = streaming;
    this.syncTimer(roomId, lock);
  }

  async sync(roomId: string): Promise<SyncResult> {
    const lock = this.lockOf(roomId);
    const stored = await this.read(roomId, lock);
    if (typeof stored !== "boolean") return stored;
    if (stored !== lock.isPrivate) this.change(roomId, lock, stored, null);
    return stored ? "private" : "public";
  }

  forget(roomId: string): void {
    const timer = this.rooms.get(roomId)?.timer;
    if (timer) clearInterval(timer);
    this.rooms.delete(roomId);
  }

  forgetAll(): void {
    for (const roomId of [...this.rooms.keys()]) this.forget(roomId);
  }

  private lockOf(roomId: string): RoomLock {
    let lock = this.rooms.get(roomId);
    if (!lock) {
      lock = { isPrivate: false, heard: null, streaming: false, changes: 0, timer: null };
      this.rooms.set(roomId, lock);
    }
    return lock;
  }

  private async read(roomId: string, lock: RoomLock): Promise<boolean | "overtaken" | "failed"> {
    const { changes } = lock;
    try {
      const isPrivate = await this.deps.isStoredPrivate(roomId, lock.heard);
      const overtaken = this.rooms.get(roomId) !== lock || lock.changes !== changes;
      return overtaken ? "overtaken" : isPrivate;
    } catch (err) {
      // While Redis is down the failed write of a lock is not repaired either.
      if (lock.heard) lock.heard = { ...lock.heard, atMs: Date.now() };
      reactError(err, { roomId }, "Livestream private flag read failed", {
        logger: this.deps.logger,
      });
      return "failed";
    }
  }

  private change(
    roomId: string,
    lock: RoomLock,
    isPrivate: boolean,
    heard: HeardLock | null,
  ): void {
    lock.isPrivate = isPrivate;
    lock.heard = heard;
    lock.changes++;
    this.syncTimer(roomId, lock);
    this.onChanged(roomId);
  }

  private syncTimer(roomId: string, lock: RoomLock): void {
    const needed = lock.isPrivate || lock.streaming;
    if (needed && !lock.timer) {
      lock.timer = setInterval(() => {
        this.sync(roomId).catch((err) =>
          reactError(err, { roomId }, "Failed to act on the stored private flag", {
            logger: this.deps.logger,
          }),
        );
      }, config.LIVESTREAM_HLS_LOCK_RECHECK_MS);
      lock.timer.unref();
    } else if (!needed && lock.timer) {
      clearInterval(lock.timer);
      lock.timer = null;
    }
  }
}

/** Box to box: a lock or unlock, with the time on the Laravel event. */
export const lockChangeSchema = roomPrivateChangedSchema.extend({
  // Absent from a box on the release before.
  versionMs: z.number().nullable().default(null),
});
export type LockChange = z.infer<typeof lockChangeSchema>;

const WRITE_RETRY_BASE_MS = 1_000;
/** As long as the time of a newer event is kept, which is what stops an outdated unlock. */
const WRITE_RETRY_FOR_MS = VERSION_TTL_SECONDS * 1_000;

interface Retry {
  change: LockChange;
  delayMs: number;
  giveUpAtMs: number;
}

/** Stores a lock or unlock, and tries a failed write again: nothing else would repair it. */
export class LockWriter {
  /** The last change per Room that is not stored yet. */
  private readonly unstored = new Map<string, LockChange>();

  constructor(
    private readonly deps: {
      /** False = a newer change is stored, or this one may be outdated. */
      store(change: LockChange, isRetry: boolean): Promise<boolean>;
      onStoredLate(change: LockChange): void;
      logger: Logger;
    },
  ) {}

  async write(change: LockChange): Promise<"stored" | "outdated" | "failed"> {
    this.unstored.set(change.roomId, change);
    const result = await this.attempt(change, false);
    if (result === "failed") {
      const giveUpAtMs = Date.now() + WRITE_RETRY_FOR_MS;
      this.retryLater({ change, delayMs: WRITE_RETRY_BASE_MS, giveUpAtMs });
    }
    return result;
  }

  private async attempt(change: LockChange, isRetry: boolean) {
    try {
      const isStored = await this.deps.store(change, isRetry);
      this.settle(change);
      return isStored ? "stored" : "outdated";
    } catch (err) {
      reactError(
        err,
        { roomId: change.roomId },
        "Failed to sync the Room's private flag from room.updated",
        { logger: this.deps.logger },
      );
      return "failed";
    }
  }

  private retryLater(retry: Retry): void {
    const { change, delayMs, giveUpAtMs } = retry;
    if (!config.LIVESTREAM_HLS_ENABLED) return this.settle(change);
    if (Date.now() + delayMs > giveUpAtMs) {
      this.settle(change);
      this.deps.logger.error(change, "Gave up storing the Room's private flag");
      return;
    }
    setTimeout(() => {
      this.retry(retry).catch((err) =>
        reactError(err, { roomId: change.roomId }, "Failed to tell a lock that was stored late", {
          logger: this.deps.logger,
        }),
      );
    }, delayMs).unref();
  }

  private async retry({ change, delayMs, giveUpAtMs }: Retry): Promise<void> {
    if (this.unstored.get(change.roomId) !== change) return;
    const result = await this.attempt(change, true);
    if (result === "stored") this.deps.onStoredLate(change);
    if (result !== "failed") return;
    const nextDelayMs = Math.min(delayMs * 2, config.LIVESTREAM_HLS_LOCK_RECHECK_MS);
    this.retryLater({ change, delayMs: nextDelayMs, giveUpAtMs });
  }

  private settle(change: LockChange): void {
    if (this.unstored.get(change.roomId) === change) this.unstored.delete(change.roomId);
  }
}
