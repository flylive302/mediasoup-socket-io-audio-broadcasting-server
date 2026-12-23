import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Logger } from "pino";
import type { LaravelClient } from "@src/integrations/laravelClient.js";
import type { RoomStatusUpdate } from "@src/integrations/types.js";
import { StatusCoalescer } from "@src/domains/room/status-coalescer.js";

// ─── Helpers ────────────────────────────────────────────────────────

const WINDOW_MS = 3000;

function createMockLaravel() {
  return {
    updateRoomStatus: vi.fn<(roomId: string, s: RoomStatusUpdate) => Promise<void>>(
      async () => {},
    ),
  } as unknown as LaravelClient & {
    updateRoomStatus: ReturnType<typeof vi.fn>;
  };
}

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as Logger;

function live(count: number): RoomStatusUpdate {
  return { is_live: count > 0, participant_count: count };
}

describe("StatusCoalescer", () => {
  let laravel: ReturnType<typeof createMockLaravel>;
  let coalescer: StatusCoalescer;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    laravel = createMockLaravel();
    coalescer = new StatusCoalescer(laravel, logger, WINDOW_MS);
    coalescer.start();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("emits at most ONE status update per Room per window, with the latest value", async () => {
    coalescer.submit("r1", live(1));
    coalescer.submit("r1", live(2));
    coalescer.submit("r1", live(3));

    // Nothing sent before the window elapses.
    expect(laravel.updateRoomStatus).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(WINDOW_MS);

    expect(laravel.updateRoomStatus).toHaveBeenCalledTimes(1);
    expect(laravel.updateRoomStatus).toHaveBeenCalledWith("r1", live(3));
  });

  it("flushes each Room independently within one window tick", async () => {
    coalescer.submit("r1", live(5));
    coalescer.submit("r2", live(0));

    await vi.advanceTimersByTimeAsync(WINDOW_MS);

    expect(laravel.updateRoomStatus).toHaveBeenCalledTimes(2);
    expect(laravel.updateRoomStatus).toHaveBeenCalledWith("r1", live(5));
    expect(laravel.updateRoomStatus).toHaveBeenCalledWith("r2", live(0));
  });

  it("does not re-emit once a window has drained the buffer", async () => {
    coalescer.submit("r1", live(2));
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(laravel.updateRoomStatus).toHaveBeenCalledTimes(1);

    // A second window with no new submits sends nothing.
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(laravel.updateRoomStatus).toHaveBeenCalledTimes(1);
  });

  it("flushNow sends immediately and cancels the buffered entry for that Room", async () => {
    coalescer.submit("r1", live(4)); // a stale participant update is buffered…
    await coalescer.flushNow("r1", { is_live: false, participant_count: 0 }); // …close pre-empts it

    expect(laravel.updateRoomStatus).toHaveBeenCalledTimes(1);
    expect(laravel.updateRoomStatus).toHaveBeenCalledWith("r1", {
      is_live: false,
      participant_count: 0,
    });

    // The buffered is_live:true must NOT resurface on the next window tick.
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(laravel.updateRoomStatus).toHaveBeenCalledTimes(1);
  });

  it("forget drops a buffered entry without sending it", async () => {
    coalescer.submit("r1", live(7));
    coalescer.forget("r1");

    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(laravel.updateRoomStatus).not.toHaveBeenCalled();
  });

  it("stop() flushes anything still pending and halts the timer", async () => {
    coalescer.submit("r1", live(9));
    await coalescer.stop();

    expect(laravel.updateRoomStatus).toHaveBeenCalledTimes(1);
    expect(laravel.updateRoomStatus).toHaveBeenCalledWith("r1", live(9));

    // Timer is cleared — further time passing emits nothing more.
    coalescer.submit("r2", live(1));
    await vi.advanceTimersByTimeAsync(WINDOW_MS * 2);
    expect(laravel.updateRoomStatus).toHaveBeenCalledTimes(1);
  });

  describe("stop() while an earlier send is still on its way", () => {
    let answer: () => void;

    beforeEach(() => {
      laravel.updateRoomStatus.mockImplementationOnce(
        () => new Promise<void>((resolve) => (answer = resolve)),
      );
    });

    async function expectStopToWaitForTheAnswer() {
      expect(laravel.updateRoomStatus).toHaveBeenCalledTimes(1);
      expect(coalescer.pendingCount()).toBe(0);
      const stopped = vi.fn();
      const stopping = coalescer.stop().then(stopped);

      await vi.advanceTimersByTimeAsync(WINDOW_MS * 5);
      expect(stopped).not.toHaveBeenCalled();

      answer();
      await stopping;
    }

    it("waits for a send the window timer started", async () => {
      coalescer.submit("r1", live(1));
      await vi.advanceTimersByTimeAsync(WINDOW_MS);
      await expectStopToWaitForTheAnswer();
    });

    it("waits for a send flushNow started", async () => {
      void coalescer.flushNow("r1", live(0));
      await expectStopToWaitForTheAnswer();
    });

    it("waits for a send that starts while it is already waiting", async () => {
      void coalescer.flushNow("r1", live(0));
      const stopped = vi.fn();
      const stopping = coalescer.stop().then(stopped);
      let answerLate!: () => void;
      laravel.updateRoomStatus.mockImplementationOnce(
        () => new Promise<void>((resolve) => (answerLate = resolve)),
      );
      void coalescer.flushNow("r2", live(0));

      answer();
      await vi.advanceTimersByTimeAsync(WINDOW_MS);
      expect(stopped).not.toHaveBeenCalled();

      answerLate();
      await stopping;
    });
  });

  it("swallows a Laravel flush failure (fire-and-forget, never throws)", async () => {
    laravel.updateRoomStatus.mockRejectedValueOnce(new Error("boom"));
    coalescer.submit("r1", live(1));

    // The flush must not throw; the failure is logged and swallowed.
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    expect(logger.error).toHaveBeenCalled();
  });
});

describe("StatusCoalescer — a Room that moved to another box", () => {
  /** Posts that end only when told to, in the order they were sent. */
  function slowLaravel() {
    const endPost: Array<() => void> = [];
    const updateRoomStatus = vi.fn(
      (_roomId: string, _status: RoomStatusUpdate) =>
        new Promise<void>((resolve) => endPost.push(resolve)),
    );
    return { endPost, updateRoomStatus };
  }

  async function isSettled(p: Promise<void>): Promise<boolean> {
    let settled = false;
    void p.then(() => (settled = true));
    await new Promise<void>((resolve) => setImmediate(resolve));
    return settled;
  }

  it("sends nothing for a muted Room: not what was buffered, not what comes later", async () => {
    vi.useFakeTimers();
    const laravel = createMockLaravel();
    const coalescer = new StatusCoalescer(laravel, logger, WINDOW_MS);
    coalescer.start();
    coalescer.submit("moved", live(3));
    coalescer.submit("other", live(1));

    coalescer.mute("moved");
    coalescer.submit("moved", live(0));
    await coalescer.flushNow("moved", live(0));
    await vi.advanceTimersByTimeAsync(WINDOW_MS);
    await coalescer.stop();

    expect(laravel.updateRoomStatus.mock.calls).toEqual([["other", live(1)]]);
    vi.useRealTimers();
  });

  it("sends again after unmute", async () => {
    const laravel = createMockLaravel();
    const coalescer = new StatusCoalescer(laravel, logger, WINDOW_MS);
    coalescer.mute("r1");
    coalescer.unmute("r1");

    await coalescer.flushNow("r1", live(2));

    expect(laravel.updateRoomStatus).toHaveBeenCalledExactlyOnceWith("r1", live(2));
  });

  it("postEnded goes past the mute, once, and the mute stays", async () => {
    vi.useFakeTimers({ now: new Date("2026-01-02T03:04:05.000Z") });
    const laravel = createMockLaravel();
    const coalescer = new StatusCoalescer(laravel, logger, WINDOW_MS);
    coalescer.mute("moved");

    await coalescer.postEnded("moved");
    await coalescer.flushNow("moved", live(1));

    expect(laravel.updateRoomStatus).toHaveBeenCalledExactlyOnceWith("moved", {
      is_live: false,
      participant_count: 0,
      ended_at: "2026-01-02T03:04:05.000Z",
      hosting_region: null,
      hosting_ip: null,
      hosting_port: null,
    });
    vi.useRealTimers();
  });

  it("a shutdown waits for a postEnded on its way", async () => {
    const laravel = slowLaravel();
    const coalescer = new StatusCoalescer(laravel as never, logger, WINDOW_MS);
    void coalescer.postEnded("moved");
    const stopped = coalescer.stop();
    expect(await isSettled(stopped)).toBe(false);
    laravel.endPost[0]!();
    expect(await isSettled(stopped)).toBe(true);
  });

  it("whenSent waits for the posts of that Room only", async () => {
    const laravel = slowLaravel();
    const coalescer = new StatusCoalescer(laravel as never, logger, WINDOW_MS);
    void coalescer.flushNow("moved", live(1));
    void coalescer.flushNow("other", live(1));
    expect(await isSettled(coalescer.whenSent("quiet"))).toBe(true);

    const sent = coalescer.whenSent("moved");
    expect(await isSettled(sent)).toBe(false);
    laravel.endPost[0]!();
    expect(await isSettled(sent)).toBe(true);
    laravel.endPost[1]!();
  });
});
