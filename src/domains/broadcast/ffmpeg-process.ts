import { spawn, type ChildProcess } from "node:child_process";
import type { Logger } from "pino";
import { metrics } from "@src/infrastructure/metrics.js";

export interface FfmpegProcessOptions {
  ffmpegPath: string;
  args: string[];
  roomId: string;
  logger: Logger;
  /** Log message of an exit nobody asked for. */
  unexpectedExitMessage: string;
  /** The owner is stopping, so any exit now is an expected one. */
  isStopping(): boolean;
  /** Each stderr chunk, after it was logged. */
  onStderr?: (text: string) => void;
  onExit?: (expected: boolean) => void;
  /** Without it a binary that cannot be launched throws, as `spawn` does by default. */
  onLaunchError?: (err: Error) => void;
}

/** One running ffmpeg with the counting and logging every HLS publisher needs. */
export class FfmpegProcess {
  private readonly proc: ChildProcess;
  /**
   * Set only by `kill()`. A SIGKILL alone proves nothing: the kernel OOM killer sends one
   * too, and the saturation alarm must see that exit as "unexpected".
   */
  private killedByUs = false;

  constructor(opts: FfmpegProcessOptions) {
    const { logger, roomId } = opts;
    const proc = spawn(opts.ffmpegPath, opts.args, { stdio: ["ignore", "ignore", "pipe"] });
    this.proc = proc;
    metrics.hlsPublishersActive.inc();
    // 'exit' never fires for a binary that cannot be launched; 'close' always follows.
    let activeGaugeHeld = true;
    const releaseActiveGauge = () => {
      if (activeGaugeHeld) {
        activeGaugeHeld = false;
        metrics.hlsPublishersActive.dec();
      }
    };

    proc.stderr?.on("data", (chunk: Buffer) => {
      // ffmpeg runs at -loglevel warning, so anything here is worth prod's info level.
      const text = chunk.toString().trim();
      logger.warn({ roomId, ffmpeg: text }, "ffmpeg");
      opts.onStderr?.(text);
    });
    proc.on("exit", (code, signal) => {
      releaseActiveGauge();
      const expected = opts.isStopping() || this.killedByUs;
      metrics.hlsPublisherExits.inc({ reason: expected ? "expected" : "unexpected" });
      if (!opts.isStopping() && signal !== "SIGKILL") {
        logger.warn({ roomId, code, signal }, opts.unexpectedExitMessage);
      }
      opts.onExit?.(expected);
    });
    proc.on("close", releaseActiveGauge);
    if (opts.onLaunchError) proc.on("error", opts.onLaunchError);
  }

  kill(): void {
    if (this.proc.killed || this.proc.exitCode !== null || this.proc.signalCode !== null) return;
    this.killedByUs = true;
    this.proc.kill("SIGKILL");
  }
}
