import { z } from "zod";
import {
  LUCKY_NUMBER_MIN,
  LUCKY_NUMBER_MAX,
} from "@src/domains/lucky-number/lucky-number.random.js";
import { config } from "@src/config/index.js";

// roomId accepts both numeric IDs ("1", "42") and UUIDs for flexibility with Laravel backend
const roomIdSchema = z.string().min(1);

const dtlsFingerprintSchema = z.object({
  algorithm: z.string(),
  value: z.string(),
});

/**
 * https://mediasoup.org/documentation/v3/mediasoup/api/#DtlsParameters
 */
const dtlsParametersSchema = z.object({
  role: z.enum(["auto", "client", "server"]).optional(),
  fingerprints: z.array(dtlsFingerprintSchema),
});

const rtpCodecParametersSchema = z.object({
  mimeType: z.string(),
  payloadType: z.number().int(),
  clockRate: z.number().int(),
  channels: z.number().int().optional(),
  parameters: z.record(z.unknown()).optional(),
  rtcpFeedback: z.array(z.object({
    type: z.string(),
    parameter: z.string().optional(),
  })).optional(),
});

const rtpHeaderExtensionSchema = z.object({
  uri: z.string(),
  id: z.number().int(),
  encrypt: z.boolean().optional(),
  parameters: z.record(z.unknown()).optional(),
});

const rtpEncodingParameterSchema = z.object({
  ssrc: z.number().int().optional(),
  rid: z.string().optional(),
  codecPayloadType: z.number().int().optional(),
  rtx: z.object({ ssrc: z.number().int() }).optional(),
  dtx: z.boolean().optional(),
  scalabilityMode: z.string().optional(),
  scaleResolutionDownBy: z.number().optional(),
  maxBitrate: z.number().int().optional(),
});

const rtcpParametersSchema = z.object({
  cname: z.string().optional(),
  reducedSize: z.boolean().optional(),
  mux: z.boolean().optional(),
});

/**
 * https://mediasoup.org/documentation/v3/mediasoup/api/#RtpParameters
 */
const rtpParametersSchema = z.object({
  mid: z.string().optional(),
  codecs: z.array(rtpCodecParametersSchema),
  headerExtensions: z.array(rtpHeaderExtensionSchema).optional(),
  encodings: z.array(rtpEncodingParameterSchema).optional(),
  rtcp: rtcpParametersSchema.optional(),
});

const rtpCodecCapabilitySchema = z.object({
  kind: z.enum(["audio", "video"]),
  mimeType: z.string(),
  preferredPayloadType: z.number().int().optional(),
  clockRate: z.number().int(),
  channels: z.number().int().optional(),
  parameters: z.record(z.unknown()).optional(),
  rtcpFeedback: z.array(z.object({
    type: z.string(),
    parameter: z.string().optional(),
  })).optional(),
});

const rtpHeaderExtensionCapabilitySchema = z.object({
  kind: z.enum(["audio", "video"]),
  uri: z.string(),
  preferredId: z.number().int(),
  preferredEncrypt: z.boolean().optional(),
  direction: z.enum(["sendrecv", "sendonly", "recvonly", "inactive"]).optional(),
});

/**
 * https://mediasoup.org/documentation/v3/mediasoup/api/#RtpCapabilities
 */
const rtpCapabilitiesSchema = z.object({
  codecs: z.array(rtpCodecCapabilitySchema),
  headerExtensions: z.array(rtpHeaderExtensionCapabilitySchema).optional(),
});

export const transportCreateSchema = z.object({
  type: z.enum(["producer", "consumer"]),
  roomId: roomIdSchema,
});

export const transportConnectSchema = z.object({
  roomId: roomIdSchema,
  transportId: z.string().uuid(),
  dtlsParameters: dtlsParametersSchema,
});

// client-driven ICE restart for transport recovery.
export const transportRestartIceSchema = z.object({
  roomId: roomIdSchema,
  transportId: z.string().uuid(),
});

export const audioProduceSchema = z.object({
  roomId: roomIdSchema,
  transportId: z.string().uuid(),
  kind: z.enum(["audio"]),
  rtpParameters: rtpParametersSchema,
  // dj-talk-over/01: purpose tag so mic + music coexist as separate producers
  // per client. Compat: a produce without `source` (pre-feature clients)
  // defaults to "mic" — matches all pre-feature traffic.
  source: z.enum(["mic", "music"]).default("mic"),
});

export const audioConsumeSchema = z.object({
  roomId: roomIdSchema,
  transportId: z.string().uuid(),
  producerId: z.string().uuid(),
  rtpCapabilities: rtpCapabilitiesSchema,
});

export const videoProduceSchema = z.object({
  roomId: roomIdSchema,
  transportId: z.string().uuid(),
  kind: z.enum(["video"]),
  rtpParameters: rtpParametersSchema,
});

export const videoConsumeSchema = z.object({
  roomId: roomIdSchema,
  transportId: z.string().uuid(),
  producerId: z.string().uuid(),
  rtpCapabilities: rtpCapabilitiesSchema,
});

export const videoSetQualitySchema = z.object({
  roomId: roomIdSchema,
  consumerId: z.string().uuid(),
  choice: z.enum(["auto", "high", "low", "audio_only"]),
  network: z.enum(["wifi", "cellular", "unknown"]),
});

export const videoCloseProducerSchema = z.object({
  roomId: roomIdSchema,
  producerId: z.string().uuid(),
});

export const videoPauseSchema = z.object({
  roomId: roomIdSchema,
});

export const videoResumeSchema = z.object({
  roomId: roomIdSchema,
});

export const livestreamEndSchema = z.object({
  roomId: roomIdSchema,
});

export const livestreamViewersSchema = z.object({
  roomId: roomIdSchema,
  // The last userId of the page before.
  cursor: z
    .string()
    .regex(/^[1-9]\d*$/)
    .refine((v) => Number.isSafeInteger(Number(v)))
    .optional(),
});


export const joinRoomSchema = z.object({
  roomId: roomIdSchema,
  ownerId: z.number().optional(), // Accepted and ignored: the owner comes from Laravel only
  // Per-room seat count from frontend (defaults to 15 for backward compat).
  // room-seat-caps: bound sourced from config.MAX_SEAT_COUNT (Laravel-authoritative 5–30).
  seatCount: z.number().int().min(1).max(config.MAX_SEAT_COUNT).default(15),
});

export const leaveRoomSchema = z.object({
  roomId: roomIdSchema,
});

// room:kick retired (ADR 0017, unified kick path) — see roomBlockSchema-style
// duration-based blocking on the Laravel HTTP side; roomKickSchema removed.

export const chatMessageSchema = z.object({
  roomId: roomIdSchema,
  content: z.string().min(1).max(500),
  type: z.enum(["text", "emoji", "sticker", "gift", "system"]).default("text"),
});

// `gift:send` is the single burst wire event.
// New FE clients send `recipientIds[]` (one burst = one event, N recipients).
// Stale/legacy FE bundles keep sending the old scalar `recipientId` shape
// indefinitely — MSAB normalizes it to a burst-of-1 at the edge
// (legacy shim kept forever, no removal date). Exactly one of the
// two must be present. recipientIds bounded by the room seat cap (30) — a
// burst can never exceed the number of seats a room can physically have.
export const sendGiftSchema = z
  .object({
    roomId: roomIdSchema,
    giftId: z.number().int().positive(),
    recipientId: z.number().int().positive().optional(),
    recipientIds: z.array(z.number().int().positive()).min(1).max(30).optional(),
    quantity: z.number().int().positive().max(9999).default(1),
    // Groups all per-recipient emits from a single send/combo press. Receivers
    // coalesce events sharing a batchId into one full-screen playback, so a
    // fan-out to N seats plays once while N separate combo presses play N times.
    batchId: z.string().min(1).max(64).optional(),
  })
  .refine((data) => data.recipientId !== undefined || data.recipientIds !== undefined, {
    message: "Either recipientId or recipientIds is required",
    path: ["recipientId"],
  });

export const prepareGiftSchema = z.object({
  roomId: roomIdSchema,
  giftId: z.number().int().positive(),
  recipientId: z.number().int().positive(),
});

export const consumerResumeSchema = z.object({
  roomId: roomIdSchema,
  consumerId: z.string().uuid(),
});

export const selfMuteSchema = z.object({
  roomId: roomIdSchema,
  producerId: z.string().uuid(),
});

export const seatTakeSchema = z.object({
  roomId: roomIdSchema,
  seatIndex: z.number().int().min(0).max(99), // 0-14 for 15 seats
});

export const seatLeaveSchema = z.object({
  roomId: roomIdSchema,
});

export const seatAssignSchema = z.object({
  roomId: roomIdSchema,
  userId: z.number().int().positive(),
  seatIndex: z.number().int().min(0).max(99),
});

export const seatRemoveSchema = z.object({
  roomId: roomIdSchema,
  userId: z.number().int().positive(),
});

export const seatMuteSchema = z.object({
  roomId: roomIdSchema,
  userId: z.number().int().positive(),
});

export const seatLockSchema = z.object({
  roomId: roomIdSchema,
  seatIndex: z.number().int().min(0).max(99),
});

export const seatInviteSchema = z.object({
  roomId: roomIdSchema,
  userId: z.number().int().positive(),
  seatIndex: z.number().int().min(0).max(99),
});

// Schema for seat:invite:accept and seat:invite:decline
// seatIndex is optional - if not provided, server looks up the pending invite by userId
export const seatInviteActionSchema = z.object({
  roomId: roomIdSchema,
  seatIndex: z.number().int().min(0).max(99).optional(),
});

// Seat Reaction — `code` is a Noto codepoint slug, e.g. "1f602" or "1f1fa-1f1f8"
// (multi-codepoint sequences joined by hyphens, as used by the Noto catalog).
export const seatReactionSchema = z.object({
  roomId: roomIdSchema,
  code: z.string().regex(/^[0-9a-f]{4,8}(-[0-9a-f]{4,8})*$/, "Invalid reaction code"),
});

// Lucky Number — owner/admin starts a round
export const luckyNumberStartSchema = z.object({
  roomId: roomIdSchema,
});

// Lucky Number — seated user picks 1–9 while a round is live
export const luckyNumberPickSchema = z.object({
  roomId: roomIdSchema,
  roundId: z.string().uuid(),
  number: z.number().int().min(LUCKY_NUMBER_MIN).max(LUCKY_NUMBER_MAX),
});

export const getUserRoomSchema = z.object({
  userId: z.number(),
});

// Laravel stores XP as decimal(15,4) and sends it via the `decimal:4` cast
// ("1234.0000"); the JWT sends whole numbers. 15 integer digits = the column's
// 11 plus headroom for a widening.
const XP_STRING = /^\d{1,15}(\.\d{1,4})?$/;
// Laravel `UpdateUserProfileRequest`: gender in:1,2,3,4.
const GENDER_MIN = 1;
const GENDER_MAX = 4;

// `.catch` alone leaves the key present as `undefined`, and the profile merge
// would then erase the stored value — so dropped keys are removed outright.
function withoutDroppedFields<T extends Record<string, unknown>>(profile: T): T {
  return Object.fromEntries(
    Object.entries(profile).filter(([, value]) => value !== undefined),
  ) as T;
}

/**
 * Schema for user:profileSync — frontend pushes updated profile fields
 * directly through the socket for immediate room propagation.
 * Visual/identity fields plus XP (updated via balance.updated) are accepted;
 * private balance fields (coins, diamonds) are excluded.
 *
 * the string fields carry explicit maximums. They were
 * bounded only because the frontend echoes Laravel-validated values — a
 * modified client emitting directly was unconstrained by the server's own
 * schema.
 *
 * ⚠️ `signature` is capped at 255, NOT the 100 used by
 * `UpdateUserProfileRequest`. Laravel's own bounds are inconsistent:
 * registration and account-restore both allow 255. Capping at 100 here would
 * silently reject profile syncs for any existing user who set a longer
 * signature through those paths. 255 is the loosest real bound, so it is the
 * safe one for a gate that only rejects.
 *
 * `vip_level` is stripped here, not in the shared `syncUserProfileInMemory` (the trusted
 * relay sends it too): VIP protection comes only from the JWT and `vip.updated`.
 * Bad XP is dropped, not fatal: it rides on every `balance.updated` echo.
 */
export const profileSyncSchema = z.object({
  profile: z.object({
    name: z.string().max(255).optional(),
    signature: z.string().max(255).optional(),
    // CDN URL — the conventional 2048-char URL ceiling, well under the
    // per-message buffer limit and far above any URL we actually emit.
    avatar: z.string().max(2048).optional(),
    frame_id: z.number().nullable().optional(),
    chat_bubble_id: z.number().nullable().optional(),
    entry_animation_id: z.number().nullable().optional(),
    data_card_id: z.number().nullable().optional(),
    mice_wave_id: z.number().nullable().optional(),
    slides_id: z.number().nullable().optional(),
    gender: z.number().int().min(GENDER_MIN).max(GENDER_MAX).optional().catch(undefined),
    wealth_xp: z.string().regex(XP_STRING).optional().catch(undefined),
    charm_xp: z.string().regex(XP_STRING).optional().catch(undefined),
    equipped_badges: z.array(z.object({
      slot_position: z.number().int(),
      badge_id: z.number().int(),
      image_url: z.string().max(2048).nullable(),
    })).optional(),
  }).transform(withoutDroppedFields),
});

export const audioPlayerPlaySchema = z.object({
  roomId: roomIdSchema,
  title: z.string().min(1).max(200),
  duration: z.number().positive(), // Duration in seconds
  // music-dj-queue/04: OTA-compatibility gate. Old FE bundles (Capacitor shells
  // lag behind web OTA) omit this flag → they MUST get today's exact behavior
  // (plain MUSIC_ALREADY_PLAYING on a live-holder denial, never enqueued). Only
  // a bundle that opts in (enqueue:true) is placed in the waiting queue.
  enqueue: z.boolean().optional().default(false),
});

// Owner force-take: same metadata shape as play; authorization (owner-only)
// and the force-overwrite of the mutex are enforced in the handler.
export const audioPlayerTakeoverSchema = z.object({
  roomId: roomIdSchema,
  title: z.string().min(1).max(200),
  duration: z.number().positive(),
});

export const audioPlayerStopSchema = z.object({
  roomId: roomIdSchema,
});

// cancel a waiting-queue spot. Removing yourself is always
// allowed, so the handler adds no GATE beyond this schema + the in-room check.
export const audioPlayerLeaveQueueSchema = z.object({
  roomId: roomIdSchema,
});

export const audioPlayerStateUpdateSchema = z.object({
  roomId: roomIdSchema,
  position: z.number().min(0), // Current position in seconds
  isPaused: z.boolean(),
});

// ─────────────────────────────────────────────────────────────────
// Video Player Schemas
// Structure only. Semantic URL rules (https, length) are a handler GATE that
// runs AFTER the feature-flag gate, so a flag-off box answers
// VIDEO_PLAYER_DISABLED rather than INVALID_PAYLOAD for a well-formed request.
// The `max(8192)` here is a size backstop, not the 2048 product rule.
// ─────────────────────────────────────────────────────────────────

const videoSourceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("youtube"),
    videoId: z.string().regex(/^[A-Za-z0-9_-]{11}$/),
  }),
  z.object({
    kind: z.literal("url"),
    url: z.string().min(1).max(8192),
    // Required: the client infers it (one implementation, frontend utils/video-source).
    container: z.enum(["mp4", "hls"]),
  }),
]);

const videoPositionSchema = z.number().finite().min(0);

export const videoPlayerPlaySchema = z.object({
  roomId: roomIdSchema,
  source: videoSourceSchema,
  title: z.string().min(1).max(200).optional(),
  durationSec: z.number().finite().positive().optional(),
});

// the owner's force-take carries the same Source as play.
export const videoPlayerTakeoverSchema = videoPlayerPlaySchema;

export const videoPlayerPositionSchema = z.object({
  roomId: roomIdSchema,
  positionSec: videoPositionSchema,
});

export const videoPlayerHeartbeatSchema = z.object({
  roomId: roomIdSchema,
  positionSec: videoPositionSchema,
  paused: z.boolean(),
});

export const videoPlayerRoomOnlySchema = z.object({
  roomId: roomIdSchema,
});

// ─────────────────────────────────────────────────────────────────
// DM Typing Indicator Schemas
// Ephemeral client→MSAB→peer relay; no persistence, no backend involvement.
// ─────────────────────────────────────────────────────────────────

const threadIdSchema = z.string().min(1);

// Socket joins/leaves a per-(thread,self) room so the peer's typing relay
// can be scoped to sockets that currently have this thread open.
export const dmThreadOpenSchema = z.object({
  threadId: threadIdSchema,
});

export const dmThreadCloseSchema = z.object({
  threadId: threadIdSchema,
});

export const dmTypingSchema = z.object({
  threadId: threadIdSchema,
  peerUserId: z.number().int().positive(),
});

// ─────────────────────────────────────────────────────────────────
// DM Presence Schemas
// Inbox-scoped online/offline subscription — never global (ADR 0021).
// Cap enforced again inside the handler (config.PRESENCE_SUBSCRIBE_MAX) since
// the numeric cap is runtime-configurable; the schema bounds array shape only.
// ─────────────────────────────────────────────────────────────────

const presenceUserIdsSchema = z
  .array(z.number().int().positive())
  .min(1)
  .max(50);

export const presenceSubscribeSchema = z.object({
  userIds: presenceUserIdsSchema,
});

export const presenceUnsubscribeSchema = z.object({
  userIds: presenceUserIdsSchema,
});

