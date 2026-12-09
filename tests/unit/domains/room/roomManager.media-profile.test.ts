import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@src/infrastructure/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@src/infrastructure/metrics.js", () => ({
  metrics: { roomsActive: { set: vi.fn() } },
}));

const flags = vi.hoisted(() => ({
  LIVESTREAM_VIDEO_ENABLED: false,
  LIVESTREAM_SPIKE_ROOM_IDS: new Set<string>(),
}));

vi.mock("@src/config/index.js", () => ({
  config: {
    INSTANCE_ID: "self",
    AWS_REGION: "test-region",
    PUBLIC_IP: "1.2.3.4",
    PORT: 3030,
    get LIVESTREAM_VIDEO_ENABLED() {
      return flags.LIVESTREAM_VIDEO_ENABLED;
    },
    get LIVESTREAM_SPIKE_ROOM_IDS() {
      return flags.LIVESTREAM_SPIKE_ROOM_IDS;
    },
  },
}));

const clusterProfiles = vi.hoisted(() => [] as unknown[]);

vi.mock("@src/domains/media/roomMediaCluster.js", () => ({
  RoomMediaCluster: class {
    audioObserver = null;
    router = { rtpCapabilities: {} };
    initialize = vi.fn().mockResolvedValue(undefined);
    close = vi.fn().mockResolvedValue(undefined);
    setActiveSpeakerDetector = vi.fn();
    constructor(_wm: unknown, _logger: unknown, profile: unknown) {
      clusterProfiles.push(profile);
    }
  },
}));

vi.mock("@src/domains/media/activeSpeaker.js", () => ({
  ActiveSpeakerDetector: class {
    start = vi.fn();
    stop = vi.fn();
  },
}));

import { RoomManager } from "@src/domains/room/roomManager.js";
import { AUDIO_ROOM_MEDIA_PROFILE } from "@src/domains/media/room-media-profile.js";

function makeRoomManager() {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const rm = new RoomManager(
    { setOnWorkerDied: vi.fn() } as any,
    {} as any,
    {} as any,
    { updateRoomStatus: vi.fn().mockResolvedValue(undefined) } as any,
    { forget: vi.fn() } as any,
  );
  (rm as any).stateRepo = {
    get: vi.fn().mockResolvedValue(null),
    save: vi.fn().mockResolvedValue(undefined),
  };
  /* eslint-enable @typescript-eslint/no-explicit-any */
  return rm;
}

describe("RoomManager builds each Room's cluster from its media profile", () => {
  beforeEach(() => {
    clusterProfiles.length = 0;
    flags.LIVESTREAM_VIDEO_ENABLED = false;
    flags.LIVESTREAM_SPIKE_ROOM_IDS = new Set();
  });

  it("flag off: a listed Room gets the Audio Room profile", async () => {
    flags.LIVESTREAM_SPIKE_ROOM_IDS = new Set(["room-1"]);
    await makeRoomManager().getOrCreateRoom("room-1");

    expect(clusterProfiles).toEqual([AUDIO_ROOM_MEDIA_PROFILE]);
  });

  it("flag on: only the listed Room gets the video profile", async () => {
    flags.LIVESTREAM_VIDEO_ENABLED = true;
    flags.LIVESTREAM_SPIKE_ROOM_IDS = new Set(["room-1"]);
    const rm = makeRoomManager();

    await rm.getOrCreateRoom("room-1");
    await rm.getOrCreateRoom("room-2");

    expect(clusterProfiles[0]).toMatchObject({ supportsVideo: true });
    expect(clusterProfiles[1]).toBe(AUDIO_ROOM_MEDIA_PROFILE);
  });
});
