/**
 * Moves live Rooms to other boxes during a drain. The users of a Room are cut and come back
 * to the same address; only then does the app ask Laravel for the Room and follow its new pin.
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
  /** A Room that Laravel would not move is tried again this long after. */
  keptRetryMs: 10_000,
  /**
   * From the cut to the claim release, all steps together. The app joins again 1-2.5 s after
   * the cut, retries once 2 s later, and then gives up.
   */
  handOverMs: 2_500,
  forceCloseMs: 500,
  /** After the claim release. The app has stopped trying by then, and the box is still up. */
  abandonedCheckMs: 8_000,
  /** Each of the two tries. */
  releaseCapMs: 1_000,
  /** Each wait outside the hand-over and the claim release. */
  stepCapMs: 3_000,
};

export interface LiveRoomMoveSummary {
  moved: number;
  /** Rooms still on this box that a try could not move. */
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
    | "markMovingAway"
    | "unmarkMovingAway"
    | "evictLocalRoom"
    | "livestreamHostOf"
    | "releaseRoomClaim"
  >;
  status: Pick<StatusCoalescer, "mute" | "unmute" | "whenSent" | "postEnded">;
  socketsInRoom(roomId: string): MovableSocket[];
  whenDisconnectsReach(stage: "left" | "done", roomId: string): Promise<void>;
  whenBroadcastIdle(roomId: string): Promise<void>;
  /** Sockets in the Room on the whole fleet. Must reject, never answer 0, when a read fails. */
  countPresent(roomId: string): Promise<number>;
  /** Straight from Redis, no cache. Must reject when the read fails. */
  ownerOf(roomId: string): Promise<string | null>;
}

interface Run {
  /** False: no new move starts; the ones that run finish. */
  active: boolean;
  cancelled: boolean;
  /** Marked, but Laravel has not answered yet. */
  readonly undecided: Set<string>;
  readonly moved: Set<string>;
  /** Room → when to try it again. The Room that waits longest comes first. */
  readonly kept: Map<string, number>;
  supported: boolean;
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

  /** The totals are live: each read counts anew, for a kept Room can also close by itself. */
  start(): LiveRoomMoveSummary {
    const { rooms } = this.deps;
    const run: Run = {
      active: true,
      cancelled: false,
      undecided: new Set(),
      moved: new Set(),
      kept: new Map(),
      supported: true,
    };
    this.run = run;
    this.loop(run).catch((err) =>
      this.deps.logger.error({ err }, "Live Room moves stopped — the drain goes on without them"),
    );
    return {
      get moved() {
        return run.moved.size;
      },
      get kept() {
        return rooms.listRoomIds().filter((roomId) => run.kept.has(roomId)).length;
      },
      get supported() {
        return run.supported;
      },
    };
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
    for (const roomId of run.undecided) this.deps.rooms.unmarkMovingAway(roomId);
    for (const roomId of run.moved) void this.forget(roomId);
  }

  private async loop(run: Run): Promise<void> {
    while (run.active) {
      for (const roomId of this.candidates(run)) {
        if (this.inFlight.size >= LIVE_ROOM_MOVE_TIMINGS.concurrency) break;
        if (this.inFlight.has(roomId)) continue;
        if (this.deps.rooms.isCascaded(roomId)) continue;
        void this.moveRoom(roomId, run);
      }
      await sleepUnref(LIVE_ROOM_MOVE_TIMINGS.rescanMs);
    }
  }

  /** Untried Rooms first: when Laravel is slow, second tries would use up every turn. */
  private candidates(run: Run): string[] {
    const held = new Set(this.deps.rooms.listRoomIds());
    for (const roomId of run.kept.keys()) if (!held.has(roomId)) run.kept.delete(roomId);
    const now = performance.now();
    const untried = [...held].filter((roomId) => !run.kept.has(roomId));
    const due = [...run.kept].flatMap(([roomId, retryAt]) => (retryAt <= now ? [roomId] : []));
    return [...untried, ...due];
  }

  private keep(roomId: string, run: Run, retryInMs: number): void {
    run.kept.delete(roomId);
    run.kept.set(roomId, performance.now() + retryInMs);
  }

  private async moveRoom(roomId: string, run: Run): Promise<void> {
    const { rooms, logger } = this.deps;
    this.inFlight.add(roomId);
    try {
      rooms.markMovingAway(roomId);
      run.undecided.add(roomId);
      if (!(await this.repin(roomId, run))) return;
      // The eviction forgets that a Room is a Livestream.
      const isLivestream = rooms.livestreamHostOf(roomId) !== null;
      const released = await this.handOver(roomId);
      // A Host who is slow to come back must not find the live ended.
      if (released && !isLivestream) void this.endIfAbandoned(roomId, run);
      run.moved.add(roomId);
      if (run.cancelled) await this.forget(roomId);
    } catch (err) {
      logger.error({ err, roomId }, "Live Room move failed");
    } finally {
      if (run.undecided.delete(roomId)) rooms.unmarkMovingAway(roomId);
      this.inFlight.delete(roomId);
    }
  }

  /** True once Laravel sends joiners to another box and the move must go through. */
  private async repin(roomId: string, run: Run): Promise<boolean> {
    const { laravel, logger, rooms } = this.deps;

    // A pin-room sent earlier must land first: after the re-pin it would bring the Room back.
    if (!(await this.capped(roomId, "earlier pin-room", () => laravel.whenPinsSettled(roomId)))) {
      this.keep(roomId, run, 0);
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
        run.kept.delete(roomId);
        return true;
      }
      pinMayHaveMoved = true;
    }

    if (answer === "unsupported") {
      run.active = false;
      run.supported = false;
      logger.warn({ roomId }, "Laravel cannot move one live Room — live Rooms stay for this drain");
    }
    this.keep(roomId, run, LIVE_ROOM_MOVE_TIMINGS.keptRetryMs);
    run.undecided.delete(roomId);
    rooms.unmarkMovingAway(roomId);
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

  /**
   * True once the claim is given up. Every step starts, even with no time left: the eviction
   * takes the Room out of the map before its first await.
   */
  private async handOver(roomId: string): Promise<boolean> {
    const { rooms, status, logger } = this.deps;
    const startedAt = performance.now();
    const spentMs = () => Math.round(performance.now() - startedAt);
    const step = (name: string, run: () => Promise<unknown>) =>
      this.capped(roomId, name, run, Math.max(0, LIVE_ROOM_MOVE_TIMINGS.handOverMs - spentMs()));

    status.mute(roomId);
    await Promise.all([
      step("disconnect handlers", () => this.closeSockets(roomId)),
      step("status post", () => status.whenSent(roomId)),
    ]);
    await step("local eviction", () => rooms.evictLocalRoom(roomId));
    // The eviction stops the publisher. A stop that ends later wipes the new box's stream.
    await step("HLS publisher", () => this.deps.whenBroadcastIdle(roomId));
    const released = await this.releaseClaim(roomId);
    logger.info({ roomId, durationMs: spentMs() }, "Live Room moved to another instance");
    return released;
  }

  /** The release deletes only this box's own claim, so a second try is safe at any time. */
  private releaseClaim(roomId: string): Promise<boolean> {
    const release = async () => {
      const { failed } = await this.deps.rooms.releaseRoomClaim(roomId);
      if (failed > 0) throw new Error("Redis refused — the claim ends with its own TTL");
    };
    return this.capped(roomId, "claim release", release, LIVE_ROOM_MOVE_TIMINGS.releaseCapMs, 2);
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

  /** On any doubt nothing is posted: the orphan sweep ends the Room some minutes later. */
  private async endIfAbandoned(roomId: string, run: Run): Promise<void> {
    await sleepUnref(LIVE_ROOM_MOVE_TIMINGS.abandonedCheckMs);
    if (run.cancelled) return;
    let abandoned = false;
    await this.capped(roomId, "abandoned check", async () => {
      if ((await this.deps.countPresent(roomId)) > 0) return;
      // Last, right before the post: a user who comes back claims the Room first.
      abandoned = (await this.deps.ownerOf(roomId)) === null;
    });
    if (!abandoned || run.cancelled) return;
    this.deps.logger.info({ roomId }, "Nobody came back to a moved Room — reported as ended");
    await this.deps.status.postEnded(roomId);
  }

  /** The disconnect handlers end with a presence count and a status: both must stay unsent. */
  private async forget(roomId: string): Promise<void> {
    await this.capped(roomId, "presence counts", () =>
      this.deps.whenDisconnectsReach("done", roomId),
    );
    this.deps.status.unmute(roomId);
    this.deps.rooms.unmarkMovingAway(roomId);
  }

  /** True when a try finished in time. Never rejects. */
  private async capped(
    roomId: string,
    step: string,
    run: () => Promise<unknown>,
    capMs: number = LIVE_ROOM_MOVE_TIMINGS.stepCapMs,
    tries = 1,
  ): Promise<boolean> {
    const attempt = async () => {
      await run();
    };
    let result = await raceCap(attempt(), capMs);
    for (let left = tries - 1; left > 0 && !result.ok; left--) {
      result = await raceCap(attempt(), capMs);
    }
    if (result.ok) return true;
    this.deps.logger.warn(
      { roomId, step, capMs, err: result.cause },
      "Live Room move: a step failed or hit its cap — going on",
    );
    return false;
  }
}
