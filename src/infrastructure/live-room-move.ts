/**
 * Moves live Rooms to other boxes during a drain, a few at a time, while this box still
 * serves the rest. Each Room's users drop and come back to the same address; the app then
 * asks Laravel for the Room and follows its new pin, inside the Seat grace.
 *
 * Drives RoomManager, StatusCoalescer and LaravelClient; drain.ts starts and ends it.
 */
import type { RoomManager } from "@src/domains/room/roomManager.js";
import type { StatusCoalescer } from "@src/domains/room/status-coalescer.js";
import type { LaravelClient } from "@src/integrations/laravelClient.js";
import type { Logger } from "@src/infrastructure/logger.js";
import type { RepinRoomAnswer } from "@src/integrations/types.js";
import { raceCap } from "./crash-shutdown.js";
import { sleepUnref } from "./drain.js";

export const LIVE_ROOM_MOVE_TIMINGS = {
  /** Rooms moving at the same time: the receiving box takes their users in small groups. */
  concurrency: 4,
  rescanMs: 250,
  repinTimeoutMs: 5_000,
  repinRetryDelayMs: 500,
  /** For each wait of a move. The app gives up its join after one `room_handover` retry. */
  stepCapMs: 3_000,
  forceCloseMs: 500,
};

/** Totals of one drain. */
export interface LiveRoomMoveSummary {
  moved: number;
  /** Rooms left here for the rest of the drain. */
  kept: number;
  /** False once Laravel turned out too old to move one named Room. */
  supported: boolean;
}

/** The slice of a Socket.IO socket the move needs. */
export interface MovableSocket {
  readonly connected: boolean;
  once(event: "disconnect", listener: () => void): unknown;
  readonly conn: { close(discard?: boolean): void };
}

export interface LiveRoomMoveDeps {
  logger: Pick<Logger, "info" | "warn" | "error">;
  laravel: Pick<LaravelClient, "repinRoom" | "assertRoomPin" | "whenPinsSettled">;
  rooms: Pick<
    RoomManager,
    | "listRoomIds"
    | "isCascaded"
    | "markMoved"
    | "unmarkMoved"
    | "evictLocalRoom"
    | "releaseMovedRoom"
  >;
  status: Pick<StatusCoalescer, "mute" | "unmute" | "whenSent">;
  /** Local sockets of the Room's clients. */
  socketsInRoom(roomId: string): MovableSocket[];
  whenDisconnectsReach(stage: "left" | "done", roomId: string): Promise<void>;
  whenBroadcastIdle(roomId: string): Promise<void>;
}

/** One drain. */
interface Run {
  /** False: no new move starts; the ones that run finish. */
  active: boolean;
  cancelled: boolean;
  /** Marked, but Laravel has not answered yet. */
  readonly undecided: Set<string>;
  readonly moved: Set<string>;
  readonly kept: Set<string>;
  readonly totals: LiveRoomMoveSummary;
}

export class LiveRoomMover {
  private run: Run | null = null;
  /** Outlives a run: a next drain must not touch a Room whose move is still ending. */
  private readonly inFlight = new Set<string>();

  constructor(private readonly deps: LiveRoomMoveDeps) {}

  /** A Room may be out of the local map while its claim is still held. */
  get busy(): boolean {
    return this.inFlight.size > 0;
  }

  /** The totals keep counting while the drain runs. */
  start(): LiveRoomMoveSummary {
    const run: Run = {
      active: true,
      cancelled: false,
      undecided: new Set(),
      moved: new Set(),
      kept: new Set(),
      totals: { moved: 0, kept: 0, supported: true },
    };
    this.run = run;
    this.loop(run).catch((err) =>
      this.deps.logger.error({ err }, "Live Room moves stopped — the drain goes on without them"),
    );
    return run.totals;
  }

  /** The drain is over. Marks stay: this box is about to go. */
  stop(): void {
    if (this.run) this.run.active = false;
  }

  /**
   * The drain was called off and this box stays. Rooms that Laravel has not moved yet are
   * free again at once. A Room past its re-pin completes its move, for its users are cut
   * already; then this box forgets it, so that it may own it again one day.
   */
  cancel(): void {
    const { run } = this;
    if (!run) return;
    this.run = null;
    run.active = false;
    run.cancelled = true;
    for (const roomId of run.undecided) this.deps.rooms.unmarkMoved(roomId);
    for (const roomId of run.moved) void this.forget(roomId);
  }

  private async loop(run: Run): Promise<void> {
    while (run.active) {
      for (const roomId of this.deps.rooms.listRoomIds()) {
        if (this.inFlight.size >= LIVE_ROOM_MOVE_TIMINGS.concurrency) break;
        if (this.inFlight.has(roomId) || run.kept.has(roomId)) continue;
        if (this.deps.rooms.isCascaded(roomId)) continue;
        void this.moveRoom(roomId, run);
      }
      await sleepUnref(LIVE_ROOM_MOVE_TIMINGS.rescanMs);
    }
  }

  private async moveRoom(roomId: string, run: Run): Promise<void> {
    const { rooms, logger } = this.deps;
    this.inFlight.add(roomId);
    try {
      rooms.markMoved(roomId);
      run.undecided.add(roomId);
      if (!(await this.repin(roomId, run))) return;
      await this.handOver(roomId);
      run.totals.moved++;
      if (run.cancelled) await this.forget(roomId);
      else run.moved.add(roomId);
    } catch (err) {
      logger.error({ err, roomId }, "Live Room move failed");
    } finally {
      if (run.undecided.delete(roomId)) rooms.unmarkMoved(roomId);
      this.inFlight.delete(roomId);
    }
  }

  /** True once Laravel sends joiners to another box and the move must go through. */
  private async repin(roomId: string, run: Run): Promise<boolean> {
    const { laravel, logger, rooms } = this.deps;

    // A pin-room sent earlier must land first: after the re-pin it would bring the Room back.
    if (!(await this.capped(roomId, "earlier pin-room", () => laravel.whenPinsSettled(roomId)))) {
      return false;
    }
    if (!run.active) return false;

    let answer = await this.askLaravel(roomId);
    let pinMayHaveMoved = answer === "failed";
    if (answer === "failed" && !run.cancelled) {
      await sleepUnref(LIVE_ROOM_MOVE_TIMINGS.repinRetryDelayMs);
      if (!run.cancelled) answer = await this.askLaravel(roomId);
    }
    if (answer === "moved") {
      if (!run.cancelled) {
        run.undecided.delete(roomId);
        return true;
      }
      pinMayHaveMoved = true;
    }

    if (answer === "unsupported") {
      run.active = false;
      run.totals.supported = false;
      logger.warn({ roomId }, "Laravel cannot move one live Room — live Rooms stay for this drain");
    }
    run.kept.add(roomId);
    run.totals.kept++;
    run.undecided.delete(roomId);
    rooms.unmarkMoved(roomId);
    if (pinMayHaveMoved) void laravel.assertRoomPin(roomId);
    logger.warn({ roomId, answer, cancelled: run.cancelled }, "Live Room stays on this instance");
    return false;
  }

  private async askLaravel(roomId: string): Promise<RepinRoomAnswer> {
    const { repinTimeoutMs } = LIVE_ROOM_MOVE_TIMINGS;
    let answer: RepinRoomAnswer = "failed";
    const ask = async () => {
      answer = await this.deps.laravel.repinRoom(roomId, repinTimeoutMs);
    };
    await this.capped(roomId, "re-pin", ask, repinTimeoutMs);
    return answer;
  }

  /** Every step runs whatever became of the one before: a Room with no box is the worst end. */
  private async handOver(roomId: string): Promise<void> {
    const { rooms, status, logger } = this.deps;
    const startedAt = Date.now();
    status.mute(roomId);
    await Promise.all([
      this.capped(roomId, "disconnect handlers", () => this.closeSockets(roomId)),
      this.capped(roomId, "status post", () => status.whenSent(roomId)),
    ]);
    await this.capped(roomId, "local eviction", () => rooms.evictLocalRoom(roomId));
    // The eviction stops the publisher. A stop that ends later wipes the new box's stream.
    await this.capped(roomId, "HLS publisher", () => this.deps.whenBroadcastIdle(roomId));
    await this.capped(roomId, "claim release", async () => {
      const { failed } = await rooms.releaseMovedRoom(roomId);
      if (failed > 0) throw new Error("Redis refused — the claim ends with its own TTL");
    });
    logger.info({ roomId, durationMs: Date.now() - startedAt }, "Live Room moved to another instance");
  }

  private async closeSockets(roomId: string): Promise<void> {
    const sockets = this.deps.socketsInRoom(roomId).filter(({ connected }) => connected);
    const allGone = Promise.all(
      sockets.map((socket) => new Promise<void>((gone) => socket.once("disconnect", gone))),
    );
    // Not socket.disconnect(): the app would then reconnect by hand, and the `reconnect`
    // event that makes it ask Laravel for the Room's new box would not fire.
    for (const { conn } of sockets) conn.close();
    // A plain close first sends what is buffered. For a dead phone that never ends.
    const force = setTimeout(() => {
      for (const socket of sockets) if (socket.connected) socket.conn.close(true);
    }, LIVE_ROOM_MOVE_TIMINGS.forceCloseMs);
    force.unref();
    await allGone;
    clearTimeout(force);
    await this.deps.whenDisconnectsReach("left", roomId);
  }

  /** The disconnect handlers end with a presence count and a status: both must stay unsent. */
  private async forget(roomId: string): Promise<void> {
    await this.capped(roomId, "presence counts", () =>
      this.deps.whenDisconnectsReach("done", roomId),
    );
    this.deps.status.unmute(roomId);
    this.deps.rooms.unmarkMoved(roomId);
  }

  /** True when the step finished. Never rejects. */
  private async capped(
    roomId: string,
    step: string,
    run: () => Promise<unknown>,
    capMs: number = LIVE_ROOM_MOVE_TIMINGS.stepCapMs,
  ): Promise<boolean> {
    const result = await raceCap(
      (async () => {
        await run();
      })(),
      capMs,
    );
    if (result.ok) return true;
    this.deps.logger.warn(
      { roomId, step, capMs, err: result.cause },
      "Live Room move: a step failed or hit its cap — going on",
    );
    return false;
  }
}
