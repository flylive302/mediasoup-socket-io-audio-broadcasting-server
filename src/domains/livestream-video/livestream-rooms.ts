import { logger } from "@src/infrastructure/logger.js";

export const VIEWER_COUNT_INTERVAL_MS = 5_000;

export interface LivestreamRoomsDeps {
  emit(roomId: string, count: number): void;
  readCount(roomId: string): Promise<number | null>;
  isEdge(roomId: string): boolean;
}

interface LivestreamRoomEntry {
  readonly hostUserId: string;
  readonly timer: NodeJS.Timeout;
  lastSentCount: number | null;
  reading: boolean;
}

export class LivestreamRooms {
  private readonly rooms = new Map<string, LivestreamRoomEntry>();

  constructor(
    private readonly deps: LivestreamRoomsDeps,
    private readonly intervalMs: number = VIEWER_COUNT_INTERVAL_MS,
  ) {}

  open(roomId: string, hostUserId: string): void {
    if (this.rooms.has(roomId)) return;
    const timer = setInterval(() => {
      void this.tick(roomId);
    }, this.intervalMs);
    timer.unref?.();
    this.rooms.set(roomId, {
      hostUserId,
      timer,
      lastSentCount: null,
      reading: false,
    });
  }

  close(roomId: string): void {
    const entry = this.rooms.get(roomId);
    if (!entry) return;
    clearInterval(entry.timer);
    this.rooms.delete(roomId);
  }

  hostUserId(roomId: string): string | null {
    return this.rooms.get(roomId)?.hostUserId ?? null;
  }

  stopAll(): void {
    for (const entry of this.rooms.values()) clearInterval(entry.timer);
    this.rooms.clear();
  }

  // Never rejects: it runs from a bare setInterval, where a rejection would
  // count toward the process's unhandled-rejection breaker.
  private async tick(roomId: string): Promise<void> {
    const entry = this.rooms.get(roomId);
    if (!entry || entry.reading) return;
    try {
      if (this.deps.isEdge(roomId)) return;
      entry.reading = true;
      const count = await this.deps.readCount(roomId);
      // Closed (or closed and reopened) while the read was in flight.
      if (this.rooms.get(roomId) !== entry) return;
      if (count === null || count === entry.lastSentCount) return;
      this.deps.emit(roomId, count);
      entry.lastSentCount = count;
    } catch (err) {
      try {
        logger.warn({ err, roomId }, "Livestream viewer count tick failed");
      } catch {
        // A throwing logger must not turn this tick into a rejection.
      }
    } finally {
      entry.reading = false;
    }
  }
}
