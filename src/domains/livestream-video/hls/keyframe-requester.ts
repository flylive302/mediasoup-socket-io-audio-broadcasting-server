export const KEYFRAME_RETRY_MS = 1_000;

/** ffmpeg lines that mean a VP8 frame was lost: it then drops the picture until a keyframe. */
const PICTURE_BROKEN =
  /sequence broken|Keyframe missing|no start marker|RTP: missed \d+ packets|Packet corrupt/;

/**
 * Says when to ask the Host for a keyframe. ffmpeg opens an SDP input read-only and never asks
 * itself, and a phone sends one only when asked: a lost packet froze the picture for good.
 */
export class KeyframeRequester {
  private broken = false;
  private lastRequestMs = -Infinity;

  constructor(private readonly request: () => void) {}

  onFfmpegOutput(text: string, nowMs: number): void {
    if (!PICTURE_BROKEN.test(text)) return;
    this.broken = true;
    this.retry(nowMs);
  }

  retry(nowMs: number): void {
    if (!this.broken || nowMs - this.lastRequestMs < KEYFRAME_RETRY_MS) return;
    this.lastRequestMs = nowMs;
    this.request();
  }

  onKeyframeSent(): void {
    this.broken = false;
    this.lastRequestMs = -Infinity;
  }
}
