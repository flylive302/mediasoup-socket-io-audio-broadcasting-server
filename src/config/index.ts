import { z } from "zod";
import "dotenv/config";
import { cpus } from "os";
import { getInstanceId } from "@src/infrastructure/instance-identity.js";

/**
 * media workers must leave one
 * vCPU free for the Node.js event loop that schedules them, and the fleet's
 * documented floor is 2 workers minimum (below that, a single worker death
 * leaves zero capacity). `vCPU − 1 >= 2` ⇒ **3 vCPU is the minimum instance
 * size this process can boot on** — this constant is that floor, asserted in
 * `initializeConfig()` below, and is the number epic 3b (instance sizing)
 * must not size below.
 */
export const MEDIASOUP_MIN_VCPU = 3;

/** vCPU − 1, reserving one core for the Node.js event loop. Never below 0. */
function deriveDefaultWorkerCount(): number {
  return Math.max(cpus().length - 1, 0);
}

/** Reusable schema for boolean-like env vars ("true"/"1" → true, else false) */
const booleanEnvSchema = z
  .enum(["true", "false", "1", "0", ""])
  .default("")
  .transform((v) => v === "true" || v === "1");

/**
 * Mirror of `booleanEnvSchema` above, but defaults to `true`. Used only for
 * flags whose SAFE/current-production default is fail-OPEN (unset env → the
 * unchanged hardcoded behavior), unlike `RATE_LIMIT_FAIL_OPEN` which defaults
 * fail-closed. See JWT_REVOCATION_FAIL_OPEN / ROOM_BLOCK_FAIL_OPEN below.
 *
 * NOT a copy-paste of `booleanEnvSchema`'s transform: `.default()` only
 * applies when the env var is unset (`undefined`); an explicit but EMPTY
 * value (`FOO=` in a templated cloud-init file, an unresolved Terraform var,
 * a blank line in a copied `.env`) is still the valid enum member `""`, which
 * bypasses `.default()` entirely. `booleanEnvSchema` treats `v === "true" ||
 * v === "1"` as true and everything else — including `""` — as false, which
 * is safe there because false already IS that helper's default. Here it
 * would silently invert `""` to fail-CLOSED, exactly the "no operational
 * change on deploy" guarantee this ticket exists to protect. So this
 * transform instead treats only an explicit "false"/"0" as false; unset,
 * `""`, "true", and "1" all resolve to the safe fail-open default.
 */
const booleanEnvSchemaDefaultTrue = z
  .enum(["true", "false", "1", "0", ""])
  .default("true")
  .transform((v) => v !== "false" && v !== "0");

/**
 * per-flag Zod shapes, defined standalone so
 * `src/domains/gift/flags.ts` can reuse the EXACT same validation for a
 * Redis-hash field value that `configSchema` uses for the env var — a value
 * that fails env parsing must also fail Redis-hash parsing, and vice versa.
 * `booleanEnvSchemaDefaultTrue` is reused as-is for `GIFT_LEGACY_SHAPE`
 * because Redis hash fields arrive as strings just like env vars.
 */
export const giftFlagShapes = {
  GIFT_BALANCE_AUTHORITY: z.enum(["off", "shadow", "redis"]),
  GIFT_LEGACY_SHAPE: booleanEnvSchemaDefaultTrue,
  GIFT_ROOM_TICK_MS: z.coerce.number().int().min(0),
  GIFT_PENDING_TTL_MS: z.coerce.number().int().min(1_000),
  GIFT_CATALOG_TTL_MS: z.coerce.number().int().min(1_000),
  // sender-partitioned flush workers. 1 = today's single flush.
  // Capped so boot reclaim can enumerate every partition's in-flight list.
  GIFT_FLUSH_PARTITIONS: z.coerce.number().int().min(1).max(16),
} as const;

function hasHlsStorage(c: {
  HLS_R2_ENDPOINT?: string | undefined;
  HLS_R2_ACCESS_KEY_ID?: string | undefined;
  HLS_R2_SECRET_ACCESS_KEY?: string | undefined;
  HLS_R2_BUCKET?: string | undefined;
  HLS_PUBLIC_BASE_URL?: string | undefined;
}): boolean {
  return Boolean(
    c.HLS_R2_ENDPOINT &&
      c.HLS_R2_ACCESS_KEY_ID &&
      c.HLS_R2_SECRET_ACCESS_KEY &&
      c.HLS_R2_BUCKET &&
      c.HLS_PUBLIC_BASE_URL,
  );
}

const configSchema = z.object({
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  PORT: z.coerce.number().default(3030),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace"])
    .default("info"),

  // SSL (required in production)
  SSL_KEY_PATH: z.string().optional(),
  SSL_CERT_PATH: z.string().optional(),

  REDIS_HOST: z.string().default("127.0.0.1"),
  REDIS_PORT: z.coerce.number().default(6379),
  REDIS_USERNAME: z.string().optional(),
  REDIS_PASSWORD: z.string().optional(),
  REDIS_DB: z.coerce.number().default(3), // Separate DB from Laravel
  REDIS_TLS: booleanEnvSchema,
  // Vultr managed Valkey presents a private CA (not in the OS trust store) —
  // path to a mounted CA bundle so `rejectUnauthorized: true` can still verify
  // it. Unset (AWS ElastiCache path): Node's default trust store is used, unchanged.
  REDIS_TLS_CA_PATH: z.string().optional(),

  // Cache-store split. REDIS_* above is the DURABLE
  // store (money queue, room/seat/block state, revocation, dedup/ordering).
  // These target the evict-freely CACHE store (rate limits, presence, socket
  // mappings, socket.io pub/sub). Unset REDIS_CACHE_HOST ⇒ the cache client IS
  // the durable client — single-store behaviour, unchanged (ship-inert).
  REDIS_CACHE_HOST: z.string().optional(),
  REDIS_CACHE_PORT: z.coerce.number().optional(),
  REDIS_CACHE_USERNAME: z.string().optional(),
  REDIS_CACHE_PASSWORD: z.string().optional(),
  REDIS_CACHE_DB: z.coerce.number().optional(),
  REDIS_CACHE_TLS: booleanEnvSchema,
  REDIS_CACHE_TLS_CA_PATH: z.string().optional(),

  // JWT Authentication (shared secret with Laravel)
  JWT_SECRET: z.string().min(32),
  // Rotation overlap only. Comma-separated OUTGOING secrets that stay valid for
  // signature verification while a rotation is in flight — Laravel and MSAB
  // cannot flip at the same instant (console edit vs ~35min fleet roll), and
  // without an overlap every token signed with the old secret is rejected in
  // the gap. Unset outside a rotation; see
  // docs/issues/secrets-repo-cleanup/01b-coordinated-rotation-runbook.md
  JWT_SECRET_PREVIOUS: z.string().default(""),
  // F-56: 24h, matching the Laravel-issued JWT lifetime. Two uses: (1) the no-exp
  // max-age ceiling in jwtValidator (Laravel always sets exp, so rarely hit), and
  // (2) the TTL for `auth:user_revoked:*` Redis keys in the event-router and backfill
  // poller — a revocation only needs to outlive the longest-lived still-valid token.
  JWT_MAX_AGE_SECONDS: z.coerce.number().default(86_400),

  // explicit, configurable fail-policy for the two
  // Redis-backed authorization gates that have ALWAYS hardcoded fail-OPEN in
  // production (jwtValidator's revocation check, and the room-block mirror's
  // GATE read) — accepting a possibly-revoked token / a possibly-blocked
  // joiner during a Redis outage, rather than locking out every user. That is
  // very likely correct (failing closed turns a Redis blip into a total
  // outage), but it used to be baked into the code with no way to flip it
  // without a release. Both default to `true` (fail-open) so shipping this
  // changes NOTHING operationally — same pattern RATE_LIMIT_FAIL_OPEN already
  // established (its own comment cross-references this fail-open as the
  // precedent), just with the opposite default polarity because these two
  // gates' current hardcoded behavior IS fail-open, not fail-closed. A Redis
  // "blip" here is seconds, not milliseconds — offline queueing is on by
  // default and ioredis's command timeout is 5s, so each gate call can hang
  // that long before the catch block (and this policy) even runs.
  JWT_REVOCATION_FAIL_OPEN: booleanEnvSchemaDefaultTrue,
  ROOM_BLOCK_FAIL_OPEN: booleanEnvSchemaDefaultTrue,

  LARAVEL_API_URL: z.string().url(),
  LARAVEL_INTERNAL_KEY: z.string().min(32), // For server-to-server auth
  // Rotation overlap only — see JWT_SECRET_PREVIOUS above. Comma-separated.
  LARAVEL_INTERNAL_KEY_PREVIOUS: z.string().default(""),
  LARAVEL_API_TIMEOUT_MS: z.coerce.number().default(30_000),

  MEDIASOUP_LISTEN_IP: z.string().default("0.0.0.0"),
  MEDIASOUP_ANNOUNCED_IP: z.string().optional(), // Public IP for production
  MEDIASOUP_RTC_MIN_PORT: z.coerce.number().default(10000),
  MEDIASOUP_RTC_MAX_PORT: z.coerce.number().default(59999),

  // single source of truth for the maximum seats a room can
  // grow to. Laravel validates seat-count changes against this same ceiling;
  // MSAB trusts backend-validated values within it (Lua seat-index bounds key
  // off RoomState.seatCount, kept in sync via syncRoomSettings in event-router).
  MAX_SEAT_COUNT: z.coerce.number().int().positive().default(30),
  MAX_ROOMS_PER_WORKER: z.coerce.number().default(100),
  MAX_LISTENERS_PER_DISTRIBUTION_ROUTER: z.coerce.number().default(700),
  // presentation-only cap on how many Speakers are surfaced as
  // "talking" in the `speaker:active` event (top-N by recency). Despite the old
  // name (MAX_ACTIVE_SPEAKERS_FORWARDED), it does NOT cap or gate audio — every
  // Speaker's audio is always forwarded to every Listener. Purely a UI highlight
  // count. See CONTEXT.md "Active Speaker".
  UI_ACTIVE_SPEAKER_HIGHLIGHT_COUNT: z.coerce.number().default(6),
  RATE_LIMIT_MESSAGES_PER_MINUTE: z.coerce.number().default(60),
  // Apple Guideline 1.2 "method for filtering objectionable content":
  // masks profanity/slurs/sexual terms in chat text before broadcast.
  // Default ON — this IS the intended production behavior, not an opt-in.
  CHAT_PROFANITY_FILTER_ENABLED: z.coerce.boolean().default(true),
  // Extra blocked words merged with the built-in list, comma-separated,
  // read once at module load by src/domains/chat/profanity.ts.
  CHAT_BLOCKED_WORDS: z.string().default(""),
  // Seat Reactions: ~1 per 1.5s per sender (ADR 0015)
  RATE_LIMIT_SEAT_REACTIONS_PER_WINDOW: z.coerce.number().default(1),
  RATE_LIMIT_SEAT_REACTIONS_WINDOW_SECONDS: z.coerce.number().default(1.5),
  // Lucky Number mini-game. Ships INERT: the flag defaults
  // off, so the start handler refuses until an operator flips it per env.
  LUCKY_NUMBER_ENABLED: booleanEnvSchema,
  LUCKY_NUMBER_ROUND_MS: z.coerce.number().int().positive().default(10_000),
  LUCKY_NUMBER_COOLDOWN_MS: z.coerce.number().int().nonnegative().default(15_000),
  LUCKY_NUMBER_MIN_SEATS: z.coerce.number().int().positive().default(2),
  // Room Video. Ships INERT: absent ⇒ false ⇒ every
  // videoPlayer:* handler refuses and the join ack never reads Redis for it.
  VIDEO_PLAYER_ENABLED: booleanEnvSchema,
  // Camera video. Off ⇒ no router gets a video codec and every video event
  // refuses. On ⇒ a Room whose Laravel kind is livestream gets VP8, read once
  // when its routers are created — a Room already live keeps its codecs.
  LIVESTREAM_VIDEO_ENABLED: booleanEnvSchema,
  // Long enough to swallow a reconnect, un-minimize or quick switch back; a
  // Viewer back after it (or in the Host's next live) plays the entry again.
  LIVESTREAM_ENTRY_DEDUPE_TTL_SEC: z.preprocess(
    (v) => (v === "" || v === undefined ? undefined : v),
    z.coerce.number().int().positive().default(300),
  ),
  // Per-Room ceiling on `livestream:entry` sends; the rest are dropped, never queued.
  LIVESTREAM_ENTRY_MAX_PER_SEC: z.preprocess(
    (v) => (v === "" || v === undefined ? undefined : v),
    z.coerce.number().int().positive().default(2),
  ),
  // Highest picture layer a Viewer's Auto choice may reach, per network type.
  // A Viewer's explicit High lifts it.
  LIVESTREAM_QUALITY_CEILING_WIFI: z.preprocess(
    (v) => (v === "" || v === undefined ? undefined : v),
    z.enum(["high", "low"]).default("high"),
  ),
  LIVESTREAM_QUALITY_CEILING_CELLULAR: z.preprocess(
    (v) => (v === "" || v === undefined ? undefined : v),
    z.enum(["high", "low"]).default("low"),
  ),
  // Min gap per layer across Viewers; mediasoup defers, never drops, and a switching Viewer keeps its
  // old layer. Capped at 2 s: a Viewer with no layer (join, Show picture after Sound only) can wait the
  // full delay, and the frontend gives up on a fresh frame after 4 s (LIVESTREAM_FRESH_FRAME_TIMEOUT_MS).
  LIVESTREAM_KEYFRAME_REQUEST_DELAY_MS: z.preprocess(
    (v) => (v === "" || v === undefined ? undefined : v),
    z.coerce.number().int().min(0).max(2000).default(1000),
  ),
  // How long a live goes on without its Host. The max is Node's own: a longer timer fires at once.
  LIVESTREAM_AWAY_TIMEOUT_MS: z.preprocess(
    (v) => (v === "" || v === undefined ? undefined : v),
    z.coerce.number().int().positive().max(2 ** 31 - 1).default(120_000),
  ),
  // Viewers in one private Livestream Room, which stays on WebRTC at any size (ADR 0072).
  LIVESTREAM_PRIVATE_VIEWER_CAP: z.preprocess(
    (v) => (v === "" || v === undefined ? undefined : v),
    z.coerce.number().int().positive().default(300),
  ),
  // Delayed HLS stream for the Viewers of a public Livestream Room beyond the limit below.
  // Uses the HLS_R2_* / HLS_PUBLIC_BASE_URL / HLS_FFMPEG_PATH / HLS_WORK_DIR of the audio tier.
  LIVESTREAM_HLS_ENABLED: booleanEnvSchema,
  // Viewers of one public Room on WebRTC (ADR 0072). The next one gets HLS, or "room_full"
  // while LIVESTREAM_HLS_ENABLED is off.
  LIVESTREAM_WEBRTC_VIEWER_LIMIT: z.preprocess(
    (v) => (v === "" || v === undefined ? undefined : v),
    z.coerce.number().int().positive().default(300),
  ),
  // How often a box compares a Room that streams HLS, or that it holds private, with the stored
  // private flag, as a lock message can be lost. The max is Node's own.
  LIVESTREAM_HLS_LOCK_RECHECK_MS: z.preprocess(
    (v) => (v === "" || v === undefined ? undefined : v),
    z.coerce.number().int().min(1_000).max(2 ** 31 - 1).default(30_000),
  ),
  // picks ~1 per 300 ms per (sender, room); FE coalesces taps.
  RATE_LIMIT_LUCKY_NUMBER_PICKS_PER_WINDOW: z.coerce.number().default(1),
  RATE_LIMIT_LUCKY_NUMBER_PICKS_WINDOW_SECONDS: z.coerce.number().default(0.3),
  // video:setQuality per (user, Room). Each switch makes the Host send a
  // keyframe that every Viewer on that layer pays for; 3 covers a fast walk
  // through the menu, anything sustained above 1/s is not a person.
  RATE_LIMIT_VIDEO_QUALITY_PER_WINDOW: z.preprocess(
    (v) => (v === "" || v === undefined ? undefined : v),
    z.coerce.number().int().positive().default(3),
  ),
  RATE_LIMIT_VIDEO_QUALITY_WINDOW_SECONDS: z.preprocess(
    (v) => (v === "" || v === undefined ? undefined : v),
    z.coerce.number().positive().default(3),
  ),
  // livestream:viewers per (user, Room). A page can cost a fleet-wide socket read; 20 covers
  // a Host scrolling 300 Viewers (10 pages) twice in a row, a non-stop script is refused.
  RATE_LIMIT_LIVESTREAM_VIEWERS_PER_WINDOW: z.preprocess(
    (v) => (v === "" || v === undefined ? undefined : v),
    z.coerce.number().int().positive().default(20),
  ),
  RATE_LIMIT_LIVESTREAM_VIEWERS_WINDOW_SECONDS: z.preprocess(
    (v) => (v === "" || v === undefined ? undefined : v),
    z.coerce.number().positive().default(10),
  ),
  // DM Typing indicator: ~1 per 2s per (sender, thread)
  RATE_LIMIT_TYPING_PER_WINDOW: z.coerce.number().default(1),
  RATE_LIMIT_TYPING_WINDOW_SECONDS: z.coerce.number().default(2),
  // deliberate fail-policy for the rate limiter on a Redis error.
  // Default false = fail-closed (preserves prior production behavior: deny on
  // Redis blip). Set true to fail-open (allow), matching jwtValidator's
  // fail-open revocation lookup — a conscious trade-off, not a silent change.
  RATE_LIMIT_FAIL_OPEN: booleanEnvSchema,

  // platform-security 05: global per-socket event budget — an in-process
  // token bucket applied ahead of the five RATE_LIMIT_* / GIFT_RATE_* limits
  // above (unchanged), so a handler with no limit of its own still has a
  // ceiling. Deliberately NOT Redis-backed — see
  // src/infrastructure/socketEventBudget.ts for why, and for the arithmetic
  // behind these two defaults. CAPACITY is the burst size (clears the
  // ~65-68 event join burst). REFILL_PER_SECOND is the sustained rate —
  // sized off the SUM of every existing per-handler ceiling that can
  // legally run at once on one socket (gift send + prepare + chat + seat
  // reaction + the periodic audioPlayer:stateUpdate ≈ 13.7/s), not just the
  // single loosest one (gift, 330/60s ≈ 5.5/s) the ticket cites as its
  // floor — sizing to the single figure alone left under 1.3x headroom on
  // that realistic combined ceiling. No fail-open/closed knob: in-process
  // state has no external dependency to fail.
  SOCKET_EVENT_BUDGET_CAPACITY: z.coerce.number().int().positive().default(100),
  SOCKET_EVENT_BUDGET_REFILL_PER_SECOND: z.coerce.number().positive().default(20),

  // platform-security 04: maximum inbound socket message size. Socket.IO's
  // own default is 1 MB — ~250x the largest thing anything legitimate sends,
  // and nobody chose it. 16 KB is the ticket's derived FLOOR (profile-sync,
  // the largest real payload, is ~3-4 KB), so `.min()` refuses to start on a
  // value below it rather than letting a tuning mistake sever live clients:
  // an over-limit message closes the CONNECTION, it is not merely dropped.
  // gift-burst-ping-timeout (2026-08-22): how long the server waits for a
  // client's pong before killing the socket. Socket.IO's default is 20 s. Prod
  // CloudWatch (7 days to 2026-08-22) showed 2,275 "ping timeout" disconnects —
  // 18% of all drops — clustered on low-end phones whose main thread is jammed
  // rendering a rapid gift combo (~2.7 s spike per gift).
  // A jammed WebView cannot answer the heartbeat, the server
  // closes the socket, and the user loses the seat mid-combo. 60 s lets a
  // render stall clear. Kept at or below SEAT_RETENTION_GRACE_MS's order so a
  // genuinely-gone client still tears down in ~85 s worst case
  // (pingInterval 25 s + this).
  SOCKET_PING_TIMEOUT_MS: z.preprocess(
    (v) => (v === "" || v === undefined ? undefined : v),
    z.coerce.number().int().min(20_000).max(120_000).default(60_000),
  ),

  // how often Socket.IO pings a
  // client to detect a dead connection. Paired with SOCKET_PING_TIMEOUT_MS —
  // a genuinely-gone client is only noticed after pingInterval + pingTimeout.
  // SEAT_RETENTION_GRACE_MS below must outlive that full window plus a
  // reconnect budget, or a heartbeat-killed seat can never be reclaimed.
  SOCKET_PING_INTERVAL_MS: z.preprocess(
    (v) => (v === "" || v === undefined ? undefined : v),
    z.coerce.number().int().min(5_000).max(60_000).default(25_000),
  ),

  SOCKET_MAX_HTTP_BUFFER_BYTES: z.coerce
    .number()
    .int()
    .min(16_384)
    .default(16_384),

  // an explicit env value always
  // wins; unset, this derives to vCPU − 1 (one core reserved for the Node.js
  // event loop) via `deriveDefaultWorkerCount()` above. See MEDIASOUP_MIN_VCPU
  // for the instance-size floor this implies, asserted in production below.
  MEDIASOUP_NUM_WORKERS: z.coerce
    .number()
    .int()
    .positive()
    .default(deriveDefaultWorkerCount),

  // increased from 30s to 120s — 30s was too aggressive during network blips
  ROOM_INACTIVITY_TIMEOUT_MS: z.coerce.number().default(120_000),
  ROOM_AUTO_CLOSE_POLL_INTERVAL_MS: z.coerce.number().default(30_000),
  // a confirmed-empty room (real socket presence == 0) must stay
  // empty for at least this long before auto-close fires, so a transient zero
  // between poll ticks (reconnect-in-progress) never ejects a returning user.
  ROOM_PRESENCE_GRACE_MS: z.coerce.number().default(15_000),
  // hold a disconnected SPEAKER's seat this long before releasing
  // it, so a genuine socket death (PWA background-kill, reconnect-failed rebuild,
  // network drop past pingTimeout) that recovers within the window keeps the same
  // slot instead of silently demoting the user to the audience. Deliberately
  // SEPARATE from (and longer than) ROOM_PRESENCE_GRACE_MS: presence-grace is a
  // "is the room empty" debounce between poll ticks; this is a per-user seat hold
  // measured from the moment the socket is declared dead (server-side disconnect
  // fires only AFTER pingTimeout), and must span a client's reconnect/rebuild. It
  // is Redis-backed (a disconnectedAt marker on the seat), not an in-memory timer,
  // so the hold survives the reconnect landing on a different same-region instance.
  // grace ≥ pingInterval +
  // pingTimeout + 10 s reconnect budget — enforced by the .refine below —
  // so a heartbeat-killed seat outlives the kill window it depends on.
  SEAT_RETENTION_GRACE_MS: z.preprocess(
    (v) => (v === "" || v === undefined ? undefined : v),
    z.coerce.number().default(120_000),
  ),
  // collapse MSAB→Laravel Room status churn to ≤1 update per Room
  // per this window (trailing-edge). Bounds the internal status POST rate so a
  // join/leave storm can no longer flood (and 429-drop against) the backend.
  ROOM_STATUS_COALESCE_WINDOW_MS: z.coerce.number().default(3_000),

  // interactive↔broadcast flip thresholds (Listener count) with
  // hysteresis. A Room promotes to broadcast at/above UP and demotes back to
  // interactive at/below DOWN; the band between (DOWN < n < UP) holds the
  // current mode so a Room on the boundary can't flap. Validated UP > DOWN.
  ROOM_BROADCAST_THRESHOLD_UP: z.coerce.number().int().positive().default(1500),
  ROOM_BROADCAST_THRESHOLD_DOWN: z.coerce.number().int().positive().default(1000),
  // temporal demote damping. A demote is eligible when listeners fall
  // to/below DOWN, but tearing the broadcast session down (stop → removeRoom wipes
  // R2 → listeners rebuffer) on a single noisy heartbeat is too destructive. Require
  // the demote condition to HOLD continuously for at least this long before acting;
  // promote stays immediate (relieve SFU load fast). Count hysteresis (UP/DOWN) plus
  // this time damping together resist flap. Default 30s; lower in tests.
  ROOM_BROADCAST_DEMOTE_GRACE_MS: z.coerce.number().int().nonnegative().default(30_000),

  GIFT_BUFFER_FLUSH_INTERVAL_MS: z.coerce.number().default(500),
  GIFT_MAX_RETRIES: z.coerce.number().default(5),
  // wall-clock budget for the per-item fallback after a
  // failed batch POST. Each item awaits Laravel in series (30 s timeout each);
  // unbounded, one bad batch held its partition for 50 × 30 s. Items not
  // reached inside the budget go back to pending untouched.
  GIFT_FALLBACK_BUDGET_MS: z.coerce.number().int().positive().default(5_000),
  GIFT_RATE_LIMIT: z.coerce.number().default(600),
  GIFT_RATE_WINDOW: z.coerce.number().default(60),

  // allow a sender to appear in their own recipient list
  // (seat check still applies). Default false — no behaviour change until
  // this is explicitly flipped.
  GIFT_ALLOW_SELF_SEND: booleanEnvSchema,

  // gift-authority-tick-fanout 03: runtime flag source (Redis hash → env →
  // default). These five are the ONLY flags this epic's `flags` module
  // resolves at runtime (src/domains/gift/flags.ts) — nothing reads them yet,
  // this ticket only builds the resolver. Env stays the fallback and the
  // authoritative value until an operator writes the matching Redis field, so
  // shipping this changes nothing operationally (ship-inert).
  GIFT_BALANCE_AUTHORITY: giftFlagShapes.GIFT_BALANCE_AUTHORITY.default("off"),
  GIFT_LEGACY_SHAPE: giftFlagShapes.GIFT_LEGACY_SHAPE,
  GIFT_ROOM_TICK_MS: giftFlagShapes.GIFT_ROOM_TICK_MS.default(0), // 0 = ticker off
  GIFT_PENDING_TTL_MS: giftFlagShapes.GIFT_PENDING_TTL_MS.default(30_000),
  GIFT_CATALOG_TTL_MS: giftFlagShapes.GIFT_CATALOG_TTL_MS.default(300_000),
  GIFT_FLUSH_PARTITIONS: giftFlagShapes.GIFT_FLUSH_PARTITIONS.default(1),
  // How often the flags module re-reads GIFT_FLAGS_REDIS_HASH from the
  // durable Redis client. Not itself flippable via the hash (chicken/egg).
  GIFT_FLAGS_REFRESH_MS: z.coerce.number().int().min(1_000).default(5_000),
  GIFT_FLAGS_REDIS_HASH: z.string().default("gift:flags"),

  DEFAULT_SEAT_COUNT: z.coerce.number().default(15),

  // DM Presence: connection-count presence keyed
  // per-user in shared Redis, no client heartbeat. TTL must comfortably
  // exceed the sweep interval so a single missed sweep tick can't lapse a
  // live connection's key; default 75s TTL / 30s sweep gives 2 full retries
  // of margin before expiry.
  PRESENCE_TTL_SECONDS: z.coerce.number().int().positive().default(75),
  PRESENCE_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
  // Cap on ids per presence:subscribe/unsubscribe call — bounds a single
  // socket's inbox-scoped room-join fan-out (open inbox list + open thread
  // is well under this in normal use).
  PRESENCE_SUBSCRIBE_MAX: z.coerce.number().int().positive().default(50),



  // Sentry (msab-sentry epic). SENTRY_DSN is OPTIONAL on purpose: config
  // validation exits the process, and telemetry must never gain the power to
  // take audio down. A missing DSN disables Sentry with a single warning
  // (src/instrument.ts). It cannot reach production silently because
  // cloud-init.sh.tpl asserts it in the required-secrets loop at provision
  // time — loud when nothing is serving traffic, silent at runtime.
  SENTRY_DSN: z.string().url().optional(),
  // Must be the IDENTICAL `sha-<commit8>` string used at image-build time for
  // the sourcemap upload, else every event mis-attributes its release and the
  // maps silently stop applying. Supplied by cloud-init from the image tag.
  SENTRY_RELEASE: z.string().optional(),
  SENTRY_ENVIRONMENT: z.string().default("production"),
  // Crash-path budgets. uncaughtException flushes inside a 3s force-exit
  // deadline; SIGTERM closes after a 120s drain (see src/index.ts).
  SENTRY_FLUSH_MS: z.coerce.number().default(2_000),
  SENTRY_CLOSE_MS: z.coerce.number().default(2_000),
  // Crash-shutdown module. Buffer flushes on the
  // crash path get this cap instead of the 30s Laravel HTTP timeout; the
  // whole crash sequence is force-exited at the hard deadline.
  CRASH_FLUSH_CAP_MS: z.coerce.number().default(2_500),
  CRASH_HARD_DEADLINE_MS: z.coerce.number().default(10_000),
  // Client-side quota control. 30/hour/instance is precisely the sustained
  // rate that keeps a 2-instance fleet inside the ~45,000 errors/month
  // headroom even if a storm never stops; burst 20 lets a real incident
  // report immediately. The bucket is PER-PROCESS — fleet total is
  // N x refill, so revisit this whenever the fleet size changes.
  SENTRY_BUCKET_CAPACITY: z.coerce.number().default(20),
  SENTRY_BUCKET_REFILL_HOUR: z.coerce.number().default(30),

  CORS_ORIGINS: z
    .string()
    .default("https://flyliveapp.com,https://www.flyliveapp.com")
    .transform((s) => new Set(s.split(",").map((o) => o.trim()))),

  ICE_STUN_URLS: z
    .string()
    .default("stun:stun.cloudflare.com:3478,stun:stun.cloudflare.com:53")
    .transform((s) => s.split(",").map((u) => u.trim()).filter(Boolean)),

  // Cloudflare Realtime TURN — dynamic credential generation (recommended)
  // Get from: Cloudflare Dashboard → Calls → Overview → your TURN key
  CLOUDFLARE_TURN_API_KEY: z.string().optional(),  // Bearer token (starts with the long hex)
  CLOUDFLARE_TURN_KEY_ID: z.string().optional(),   // Key ID (short hex, part of the API URL)

  // AWS Region (for cross-region room routing)
  AWS_REGION: z.string().default("ap-south-1"),

  // Ticket 26: SQS queue consumer for Laravel economy events (queue built by
  // ticket 25, shape per ADR 0029). Unset = consumer disabled — the HTTP
  // ingest path carries events, production behaviour unchanged. Set to the
  // msab-events.fifo queue URL at cutover. Auth is the instance IAM role.
  EVENT_QUEUE_URL: z.string().default(""),

  // kill switch for the HTTP event-ingest fallback. Stays `true`
  // until the SQS transport (EVENT_QUEUE_URL above + MSAB_TRANSPORT=sqs on
  // the Laravel side) is observed carrying real production traffic — then the
  // operator flips this to `false` and POST /api/events returns 410. Flipping
  // back re-enables it: retirement is reversible by configuration until the
  // observation window closes. Default-true schema so an unset or
  // templated-empty value keeps the live transport on (fail-open).
  EVENT_HTTP_INGEST_ENABLED: booleanEnvSchemaDefaultTrue,

  // how often the audio-quality sampler
  // snapshots live client legs and republishes the percentile gauges.
  // Scores themselves are pushed by the SFU as they change, so this only
  // controls scrape freshness, not measurement cost. 15s sits comfortably
  // under a typical 30-60s Prometheus scrape so no tick is ever missed.
  AUDIO_QUALITY_SAMPLE_INTERVAL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(15_000),

  // how often the deep RTP statistics sweep
  // polls every live client leg for packet loss, jitter and round-trip time.
  //
  // 🔴 DELIBERATELY SEPARATE FROM, AND SLOWER THAN, THE SAMPLER ABOVE. That
  // one only re-publishes scores the SFU already pushed, so it costs nothing
  // per leg. This one makes a round trip into the media worker PER LEG, so
  // its cost scales with live capacity. Slower than the scrape interval is
  // fine — the last sweep's numbers are held and re-published on every
  // publish tick rather than the series disappearing in between.
  AUDIO_RTP_SWEEP_INTERVAL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(60_000),

  // Maximum stats round trips outstanding at once. A full-fan-out sweep would
  // fire one request per live leg down a single worker channel and degrade
  // the audio it is measuring; this is the ceiling that prevents it.
  AUDIO_RTP_SWEEP_CONCURRENCY: z.coerce.number().int().positive().default(16),

  // the score at or below which a client leg
  // counts as degraded and earns a log event on the complaint path.
  // mediasoup scores 0-10 with 10 best; sustained values at or below 5 are the
  // range where a listener actually notices. Mirrors DEFAULT_DEGRADED_SCORE in
  // qualityAggregator.ts, which stays the fallback for direct callers of that
  // pure function — config must not be imported into the test seam.
  AUDIO_QUALITY_DEGRADED_SCORE: z.coerce.number().min(0).max(10).default(5),

  // Minimum gap between two log events for the SAME client leg.
  //
  // 🔴 THIS IS WHAT MAKES A LOG-BASED COMPLAINT PATH VIABLE. A degraded leg is
  // degraded on every sampler tick, so without it one bad participant writes a
  // line every AUDIO_QUALITY_SAMPLE_INTERVAL_MS for as long as they stay in
  // the room. 60s keeps roughly one line per minute per leg — enough
  // resolution to bound when a degradation started and stopped, which is the
  // question a complaint actually asks.
  AUDIO_QUALITY_EVENT_MIN_INTERVAL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(60_000),

  // Hard ceiling on quality events written per tick, across every leg.
  //
  // The interval above bounds one leg over TIME; this bounds the instance over
  // BREADTH, because the incidents worth logging degrade every leg at once.
  // Events are written worst-score-first and the remainder is collapsed into a
  // single summary line. Same principle as the sweep concurrency cap: the
  // instrument must not become the incident.
  AUDIO_QUALITY_EVENT_MAX_PER_TICK: z.coerce
    .number()
    .int()
    .positive()
    .default(50),

  // SFU Cascade (Phase 5)
  CASCADE_ENABLED: booleanEnvSchema,                      // Feature flag, default false
  // CASCADE_THRESHOLD removed: defined and shipped to every
  // instance env since Phase 5, but never read by any code in MSAB or Laravel —
  // the edge-spawn decision it named was never built. Dead config, not a knob.
  INTERNAL_API_KEY: z.string().default(""),                // Shared secret for instance-to-instance auth
  // Rotation overlap only — see JWT_SECRET_PREVIOUS above. Comma-separated.
  INTERNAL_API_KEY_PREVIOUS: z.string().default(""),
  PUBLIC_IP: z.string().default(""),                       // This instance's public IP (from IMDS or env)
  // aws-app-affinity/12: operator attestation that Room-affinity guarantees
  // (tickets 07 Room pinned to a healthy instance, 09 drain moves Rooms, 11
  // client follows a moved Room) are actually live for this deployment.
  // MSAB cannot verify affinity itself — there is no local signal for it —
  // so this is a deploy-time promise, not a measurement. It exists ONLY to
  // gate the reverse boot assertion below: CASCADE_ENABLED=false is safe
  // only once every socket (speaker or listener) is guaranteed to land on
  // the Room's owning instance. Without that, a join on a non-owning
  // instance hits the hard failure in
  // src/domains/room/handlers/join-room.handler.ts ("another instance owns
  // it but cascade edge setup failed"). Default false: until 07/09/11 ship,
  // there is nothing to attest to.
  AFFINITY_ENABLED: booleanEnvSchema,

  // LL-HLS broadcast publish tier. When a Room flips to broadcast
  // mode (realtime-08 threshold), the server mixes every seated speaker into one
  // HLS stream (FFmpeg) and publishes it to R2 → Cloudflare CDN; passive
  // Listeners play it instead of N WebRTC consumers. All gated behind
  // BROADCAST_HLS_ENABLED (default off). The HLS_R2_* + HLS_PUBLIC_BASE_URL are
  // optional in the schema but REQUIRED-when-enabled (refine below), so default
  // dev/test boots untouched while a misconfigured prod fails fast.
  BROADCAST_HLS_ENABLED: booleanEnvSchema,
  HLS_R2_ENDPOINT: z.string().url().optional(),            // https://<acct>.r2.cloudflarestorage.com
  HLS_R2_ACCESS_KEY_ID: z.string().optional(),
  HLS_R2_SECRET_ACCESS_KEY: z.string().optional(),
  HLS_R2_BUCKET: z.string().optional(),
  HLS_PUBLIC_BASE_URL: z.string().url().optional(),        // https://live.flyliveapp.com (no trailing slash)
  HLS_FFMPEG_PATH: z.string().default("ffmpeg"),
  HLS_WORK_DIR: z.string().default("/tmp/flylive-hls"),
  // Short-segment HLS (R2 is object storage, not an LL-HLS origin): ~1s segments
  // → ~3–5s glass-to-glass, which is the realtime-09 "~2–5s" target.
  HLS_SEGMENT_DURATION_SEC: z.coerce.number().positive().default(1),
  HLS_PLAYLIST_SIZE: z.coerce.number().int().positive().default(6),
  // Topology changes (seat join/leave, moderator force-mute) restart FFmpeg;
  // debounce coalesces a burst into one restart so a flurry of seat changes
  // rebuffers Listeners once, not N times.
  HLS_RESTART_DEBOUNCE_MS: z.coerce.number().int().nonnegative().default(1500),
})
  .refine(
    (c) => c.ROOM_BROADCAST_THRESHOLD_UP > c.ROOM_BROADCAST_THRESHOLD_DOWN,
    {
      message:
        "ROOM_BROADCAST_THRESHOLD_UP must be greater than ROOM_BROADCAST_THRESHOLD_DOWN (hysteresis band).",
      path: ["ROOM_BROADCAST_THRESHOLD_UP"],
    },
  )
  .refine((c) => !c.LIVESTREAM_HLS_ENABLED || hasHlsStorage(c), {
    message:
      "LIVESTREAM_HLS_ENABLED=true requires HLS_R2_ENDPOINT, HLS_R2_ACCESS_KEY_ID, HLS_R2_SECRET_ACCESS_KEY, HLS_R2_BUCKET, and HLS_PUBLIC_BASE_URL.",
    path: ["LIVESTREAM_HLS_ENABLED"],
  })
  .refine(
    (c) => !c.BROADCAST_HLS_ENABLED || hasHlsStorage(c),
    {
      message:
        "BROADCAST_HLS_ENABLED=true requires HLS_R2_ENDPOINT, HLS_R2_ACCESS_KEY_ID, HLS_R2_SECRET_ACCESS_KEY, HLS_R2_BUCKET, and HLS_PUBLIC_BASE_URL.",
      path: ["BROADCAST_HLS_ENABLED"],
    },
  )
  .refine(
    (c) => c.PRESENCE_TTL_SECONDS * 1000 > c.PRESENCE_SWEEP_INTERVAL_MS,
    {
      message:
        "PRESENCE_TTL_SECONDS must be greater than PRESENCE_SWEEP_INTERVAL_MS (in seconds) — otherwise a single sweep tick can't outrun expiry.",
      path: ["PRESENCE_TTL_SECONDS"],
    },
  )
  .refine(
    (c) =>
      c.SEAT_RETENTION_GRACE_MS >=
      c.SOCKET_PING_INTERVAL_MS + c.SOCKET_PING_TIMEOUT_MS + 10_000,
    (c) => ({
      message: `SEAT_RETENTION_GRACE_MS (${c.SEAT_RETENTION_GRACE_MS}) must be >= SOCKET_PING_INTERVAL_MS (${c.SOCKET_PING_INTERVAL_MS}) + SOCKET_PING_TIMEOUT_MS (${c.SOCKET_PING_TIMEOUT_MS}) + 10000ms reconnect budget.`,
      path: ["SEAT_RETENTION_GRACE_MS"],
    }),
  );

/**
 * INSTANCE_ID is intentionally NOT a Zod field — it must come from IMDSv2
 * (or `INSTANCE_ID_OVERRIDE` for local two-instance tests), never from a
 * generic env var. Allowing env to set it would invite split-brain.
 */
export type Config = z.infer<typeof configSchema> & {
  /** Resolved by `initializeConfig()` from IMDSv2 / hostname / test override. */
  INSTANCE_ID: string;
};

/**
 * Validated configuration object — fails fast on invalid env.
 * `INSTANCE_ID` is empty until `initializeConfig()` resolves it; readers must
 * be invoked after that point (the boot sequence in `src/index.ts` enforces
 * this by awaiting `initializeConfig()` before bootstrapping the server).
 */
export const config: Config = {
  ...configSchema.parse(process.env),
  INSTANCE_ID: "",
};

let initialized = false;

/**
 * Resolve runtime-discovered config (instance identity) and run hard
 * production assertions. Must be awaited before any code that reads
 * `config.INSTANCE_ID` or relies on cascade prerequisites.
 */
export async function initializeConfig(): Promise<void> {
  if (initialized) return;

  config.INSTANCE_ID = await getInstanceId();

  if (config.NODE_ENV === "production") {
    if (!config.INSTANCE_ID || config.INSTANCE_ID === "unknown") {
      throw new Error(
        "[config] INSTANCE_ID could not be resolved — IMDSv2 unreachable AND os.hostname() returned empty/unknown. This indicates a real outage, not a config issue.",
      );
    }
    // TURN must be configured in production. STUN-only silently fails
    // for users behind symmetric NAT (common on India/EU mobile carriers) —
    // the prime suspect for "audio won't connect". Fail fast at boot instead
    // of degrading invisibly. Dev/test still boot STUN-only (iceServers.ts).
    if (!config.CLOUDFLARE_TURN_API_KEY || !config.CLOUDFLARE_TURN_KEY_ID) {
      throw new Error(
        "[config] Production requires CLOUDFLARE_TURN_API_KEY and CLOUDFLARE_TURN_KEY_ID. " +
          "STUN-only mode cannot serve users behind symmetric NAT. Set both (Cloudflare Dashboard → Calls → TURN).",
      );
    }
    if (config.CASCADE_ENABLED && !config.INTERNAL_API_KEY) {
      throw new Error(
        "[config] CASCADE_ENABLED=true requires INTERNAL_API_KEY. Cross-instance HTTP calls will fail without it.",
      );
    }
    if (config.CASCADE_ENABLED && !config.PUBLIC_IP) {
      throw new Error(
        "[config] CASCADE_ENABLED=true requires PUBLIC_IP. Edges cannot reach this instance for pipe handshakes. (Hint: PUBLIC_IP is set by user-data.sh from IMDSv2 — check its fail-fast logic.)",
      );
    }
    // aws-app-affinity/12: the reverse direction. With cascade off, a socket
    // that lands on a non-owning same-region instance gets a hard join
    // failure (src/domains/room/handlers/join-room.handler.ts — "another
    // instance owns it but cascade edge setup failed"). That's only safe
    // once affinity (07/09/11) guarantees every socket lands on the Room's
    // owning instance. AFFINITY_ENABLED is an operator attestation, not
    // something this process can measure — refuse to boot rather than serve
    // failed joins in the unattested combination.
    if (!config.CASCADE_ENABLED && !config.AFFINITY_ENABLED) {
      throw new Error(
        "[config] CASCADE_ENABLED=false requires AFFINITY_ENABLED=true. Without cascade AND without an affinity attestation, a socket landing on a non-owning instance in the same region gets a hard join failure (listeners included). Set AFFINITY_ENABLED=true only once room-affinity guarantees (07/09/11) are actually live for this deployment.",
      );
    }
    // below MEDIASOUP_MIN_VCPU,
    // vCPU − 1 drops under the documented 2-worker floor — do NOT clamp this
    // up, a clamp silently reproduces today's zero-reserve contention on an
    // undersized box. Fail to boot instead, naming the required size.
    if (config.MEDIASOUP_NUM_WORKERS < MEDIASOUP_MIN_VCPU - 1) {
      throw new Error(
        `[config] MEDIASOUP_NUM_WORKERS resolved to ${config.MEDIASOUP_NUM_WORKERS}, below the 2-worker floor. ` +
          `Production requires at least ${MEDIASOUP_MIN_VCPU} vCPU (workers derive as vCPU − 1, one core reserved ` +
          `for the Node.js event loop that schedules them). Resize the instance.`,
      );
    }
  }

  initialized = true;
}

