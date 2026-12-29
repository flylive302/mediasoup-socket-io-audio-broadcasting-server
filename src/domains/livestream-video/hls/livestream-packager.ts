import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "pino";
import { FfmpegProcess } from "@src/domains/broadcast/ffmpeg-process.js";
import type { HlsObjectStore } from "@src/domains/broadcast/hls-uploader.js";
import { reactError } from "@src/shared/react-error.js";
import { KeyframeRequester } from "./keyframe-requester.js";
import type { PackagerLegs } from "./packager-legs.js";
import { SegmentMirror } from "./segment-mirror.js";
import { buildPackagerArgs, buildPackagerSdp } from "./video-hls-pipeline.js";

/** Time for ffmpeg to open its ports. */
const PORT_BIND_MS = 500;
const POLL_MS = 200;
/** A variant with nothing new for this long, the start included, is stuck. */
const STALL_MS = 15_000;
/** ffmpeg shows nothing before a keyframe, and the first request can get lost. */
const FIRST_KEYFRAMES_MS = [0, 1_000, 2_000, 4_000];

export interface PackagerOptions {
  roomId: string;
  /** Key prefix on the object store; new for every packager. */
  prefix: string;
  workDir: string;
  ffmpegPath: string;
  openLegs(): Promise<PackagerLegs>;
  store: HlsObjectStore;
  logger: Logger;
  /** A player can start now. At most once. */
  onLive(): void;
  /** It broke on its own; the owner must still call `stop`. At most once. */
  onFailed(reason: string): void;
}

/** One ffmpeg run of a Livestream Room: RTP in, the quality ladder on the object store out. */
export class LivestreamPackager {
  private legs: PackagerLegs | null = null;
  private ffmpeg: FfmpegProcess | null = null;
  private readonly mirror: SegmentMirror;
  private readonly keyframes = new KeyframeRequester(() => this.requestKeyframe());
  private readonly timers = new Set<NodeJS.Timeout>();
  private stopping = false;
  private failed = false;
  private live = false;
  private pass: Promise<void> = Promise.resolve();

  constructor(private readonly opts: PackagerOptions) {
    this.mirror = new SegmentMirror(
      opts.prefix,
      opts.workDir,
      opts.store,
      () => this.stopping,
    );
  }

  async start(): Promise<void> {
    const { roomId, workDir, ffmpegPath, logger } = this.opts;
    const legs = await this.opts.openLegs();
    this.legs = legs;
    await mkdir(workDir, { recursive: true });
    const sdpPath = join(workDir, "input.sdp");
    await writeFile(sdpPath, buildPackagerSdp(legs.video, legs.audio), "utf8");

    legs.onKeyframeSent(() => this.keyframes.onKeyframeSent());
    this.ffmpeg = new FfmpegProcess({
      ffmpegPath,
      args: buildPackagerArgs(sdpPath, workDir, legs.audio !== null),
      roomId,
      logger,
      unexpectedExitMessage: "Livestream packager: ffmpeg exited unexpectedly",
      isStopping: () => this.stopping,
      onStderr: (text) => this.keyframes.onFfmpegOutput(text, Date.now()),
      onExit: (expected) => {
        if (!expected) this.fail("ffmpeg exited");
      },
      onLaunchError: (err) => {
        reactError(err, { roomId }, "Livestream packager: ffmpeg could not be started", {
          level: "error",
          logger,
        });
        this.fail("ffmpeg could not be started");
      },
    });

    await new Promise((resolve) => setTimeout(resolve, PORT_BIND_MS));
    await legs.resume();
    for (const delayMs of FIRST_KEYFRAMES_MS) this.after(delayMs, () => this.requestKeyframe());
    this.after(POLL_MS, () => this.poll());
  }

  /** Works after a failed or half-done start too. */
  async stop(): Promise<void> {
    this.stopping = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.ffmpeg?.kill();
    this.legs?.close();
    // An upload that ends after the delete would leave its file behind.
    await this.pass;
    await this.mirror.end();
    await rm(this.opts.workDir, { recursive: true, force: true });
  }

  private poll(): void {
    this.pass = this.publish().catch((err) =>
      reactError(err, { roomId: this.opts.roomId }, "Livestream packager: publish pass failed", {
        logger: this.opts.logger,
      }),
    );
    void this.pass.then(() => {
      if (!this.failed) this.after(POLL_MS, () => this.poll());
    });
  }

  private async publish(): Promise<void> {
    this.keyframes.retry(Date.now());
    await this.mirror.pass();
    if (this.stopping) return;
    if (this.mirror.idleMs(Date.now()) > STALL_MS) {
      this.fail("no new segment");
      return;
    }
    if (this.mirror.isLive && !this.live) {
      this.live = true;
      this.opts.onLive();
    }
  }

  private fail(reason: string): void {
    if (this.failed || this.stopping) return;
    this.failed = true;
    this.opts.onFailed(reason);
  }

  private requestKeyframe(): void {
    // Rejects when the Host's picture just closed; the owner stops this packager then.
    this.legs?.requestKeyframe().catch((err: unknown) =>
      this.opts.logger.debug({ err, roomId: this.opts.roomId }, "Packager keyframe request failed"),
    );
  }

  private after(delayMs: number, run: () => void): void {
    if (this.stopping) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, delayMs);
    timer.unref();
    this.timers.add(timer);
  }
}
