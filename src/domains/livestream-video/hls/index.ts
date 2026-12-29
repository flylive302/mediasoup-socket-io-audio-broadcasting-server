import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Server } from "socket.io";
import { config } from "@src/config/index.js";
import { logger } from "@src/infrastructure/logger.js";
import type { MixerPortRegistry } from "@src/domains/broadcast/index.js";
import { HLS_FILES } from "@src/domains/broadcast/hls-pipeline.js";
import { R2HlsUploader } from "@src/domains/broadcast/hls-uploader.js";
import type { RoomManager } from "@src/domains/room/roomManager.js";
import { hostInputsOf } from "./host-inputs.js";
import { LivestreamHlsController } from "./livestream-hls-controller.js";
import { LivestreamPackager } from "./livestream-packager.js";
import { openPackagerLegs } from "./packager-legs.js";
import { ROOM_PRIVATE_CHANGED } from "./playback.js";
import { lockChangeSchema, storedPrivateReader } from "./stored-lock.js";

export { LivestreamHlsController } from "./livestream-hls-controller.js";
export type { LivestreamPlayback } from "./playback.js";

/** Apart from the audio tier's `<roomId>/`: that tier deletes everything below its own prefix. */
const KEY_ROOT = "live";
/** One hung request must not hold up the stop of a live. */
const STORE_TIMEOUT_MS = 4_000;

/** With LIVESTREAM_HLS_ENABLED off nothing here ever starts, and every Viewer is on WebRTC. */
export function createLivestreamHls(
  io: Server,
  roomManager: RoomManager,
  ports: MixerPortRegistry,
): LivestreamHlsController {
  const store = config.LIVESTREAM_HLS_ENABLED
    ? new R2HlsUploader(
        {
          endpoint: config.HLS_R2_ENDPOINT!,
          accessKeyId: config.HLS_R2_ACCESS_KEY_ID!,
          secretAccessKey: config.HLS_R2_SECRET_ACCESS_KEY!,
          bucket: config.HLS_R2_BUCKET!,
          requestTimeoutMs: STORE_TIMEOUT_MS,
        },
        logger,
      )
    : null;

  return new LivestreamHlsController({
    enabled: store !== null,
    hostInputs: (roomId) =>
      hostInputsOf(
        roomManager.getRoom(roomId),
        roomManager.livestreamHostOf(roomId),
        roomManager.livestreamHostAway.statusOf(roomId),
      ),
    isStoredPrivate: storedPrivateReader(async (roomId) => {
      const state = await roomManager.state.get(roomId);
      return (
        state && {
          isPrivate: state.isPrivate === true,
          versionMs: state.privateVersionMs ?? null,
        }
      );
    }),
    createPackager(roomId, inputs, events) {
      if (!store) throw new Error("Livestream HLS is off");
      // New for every run: the CDN keeps segments, so a reused name would replay the old picture.
      const run = randomBytes(6).toString("hex");
      const prefix = `${KEY_ROOT}/${roomId}/${run}`;
      return {
        url: `${config.HLS_PUBLIC_BASE_URL}/${prefix}/${HLS_FILES.master}`,
        packager: new LivestreamPackager({
          roomId,
          prefix,
          workDir: join(config.HLS_WORK_DIR, `${KEY_ROOT}-${roomId}-${run}`),
          ffmpegPath: config.HLS_FFMPEG_PATH,
          openLegs: () => {
            const router = roomManager.getRoom(roomId)?.router;
            if (!router) throw new Error("The Room has no router");
            return openPackagerLegs(router, inputs, ports);
          },
          store,
          logger,
          ...events,
        }),
      };
    },
    emit: (socketIds, event, payload) => {
      io.local.to(socketIds).emit(event, payload);
    },
    logger,
  });
}

/** With a queue only one box gets the Laravel event; the others hear of the lock here. */
export function listenForPrivateChanges(io: Server, roomManager: RoomManager): void {
  io.on(ROOM_PRIVATE_CHANGED, (payload: unknown) => {
    // GATE
    const change = lockChangeSchema.safeParse(payload);
    if (!change.success) {
      logger.warn({ issues: change.error.issues }, "Bad lock message from another box — dropped");
      return;
    }
    roomManager.onRoomPrivateChanged(change.data);
  });
}
