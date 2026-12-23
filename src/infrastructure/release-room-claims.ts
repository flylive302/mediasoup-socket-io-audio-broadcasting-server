/**
 * Graceful-shutdown step: give up this box's Room claims, so another box can serve
 * the returning users now. It never rejects; a claim it misses ends with its own TTL.
 */
import type { ReleaseResult } from "@src/domains/room/room-registry.js";
import type { Logger } from "@src/infrastructure/logger.js";
import { raceCap } from "./crash-shutdown.js";

const BROADCAST_WAIT_CAP_MS = 5_000;
const RELEASE_CAP_MS = 3_000;

export interface ReleaseRoomClaimsDeps {
  logger: Pick<Logger, "info" | "warn">;
  whenBroadcastsIdle: () => Promise<void>;
  releaseOwnership: () => Promise<ReleaseResult>;
}

export async function releaseRoomClaims(deps: ReleaseRoomClaimsDeps): Promise<void> {
  const { logger } = deps;

  // A broadcast stop wipes the Room's stored HLS files. If it ended after another box
  // took the Room, it would delete that box's new stream.
  const broadcasts = await raceCap(deps.whenBroadcastsIdle(), BROADCAST_WAIT_CAP_MS);
  if (!broadcasts.ok) {
    logger.warn(
      { err: broadcasts.cause },
      "Broadcast operations still running at the cap — releasing Room claims anyway",
    );
  }

  let counts: ReleaseResult = { rooms: 0, released: 0, failed: 0 };
  const release = async () => {
    counts = await deps.releaseOwnership();
  };
  const released = await raceCap(release(), RELEASE_CAP_MS);
  if (!released.ok) {
    logger.warn({ err: released.cause }, "Room claims not released — they expire with their TTL");
    return;
  }
  logger.info(counts, "Room claims released");
}
