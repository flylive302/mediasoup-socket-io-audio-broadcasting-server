import { describe, expect, it, vi } from "vitest";

const config = vi.hoisted(() => ({
  LIVESTREAM_HLS_ENABLED: false,
  HLS_R2_ENDPOINT: "https://r2.test",
  HLS_R2_ACCESS_KEY_ID: "k",
  HLS_R2_SECRET_ACCESS_KEY: "s",
  HLS_R2_BUCKET: "b",
  HLS_PUBLIC_BASE_URL: "https://cdn.test",
  HLS_WORK_DIR: "/tmp/never-written",
  HLS_FFMPEG_PATH: "ffmpeg",
}));
vi.mock("@src/config/index.js", () => ({ config }));
vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const packagers = vi.hoisted(() => [] as { roomId: string; prefix: string }[]);
vi.mock("@src/domains/livestream-video/hls/livestream-packager.js", () => ({
  LivestreamPackager: class {
    constructor(opts: { roomId: string; prefix: string }) {
      packagers.push(opts);
    }
    start = async () => {};
    stop = async () => {};
  },
}));

import { createLivestreamHls } from "@src/domains/livestream-video/hls/index.js";

/** A live Host, seen through the Room manager, and one Viewer asked onto the tier. */
async function addViewerWithFlag(enabled: boolean) {
  config.LIVESTREAM_HLS_ENABLED = enabled;
  packagers.length = 0;
  const roomManager = {
    getRoom: () => ({
      getVideoProducerOf: () => ({ id: "v", paused: false }),
      getSourceProducers: () => [],
    }),
    livestreamHostOf: () => "9",
    livestreamHostAway: { statusOf: () => ({ hostLive: true, hostAway: null }) },
  };
  const hls = createLivestreamHls({} as never, roomManager as never, {} as never);
  hls.addViewer("7", "s1");
  await hls.whenIdle();
  const result = { enabled: hls.enabled, tier: hls.playbackOf("7", "s1").tier, packagers: [...packagers] };
  hls.stopAll();
  return result;
}

describe("LIVESTREAM_HLS_ENABLED is the one switch of the tier", () => {
  it("off: even a Viewer pushed onto the tier starts nothing", async () => {
    expect(await addViewerWithFlag(false)).toEqual({ enabled: false, tier: "webrtc", packagers: [] });
  });

  it("on: the same call starts a packager, below the tier's own key prefix", async () => {
    const { enabled, tier, packagers: made } = await addViewerWithFlag(true);

    expect([enabled, tier]).toEqual([true, "hls"]);
    expect(made).toHaveLength(1);
    expect(made[0]!.prefix).toMatch(/^live\/7\/[0-9a-f]{12}$/);
  });
});
