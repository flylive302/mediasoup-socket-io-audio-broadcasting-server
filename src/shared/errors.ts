export const Errors = {
  INVALID_PAYLOAD: "Invalid payload",
  INTERNAL_ERROR: "Internal server error",
  NOT_AUTHORIZED: "Not authorized",
  RATE_LIMITED: "Too many requests",
  CANNOT_GIFT_SELF: "Cannot send gift to yourself",
  RECIPIENT_NOT_SEATED: "Recipient is not seated",
  // lucky-burst-draw 08: raised only when every recipient in a burst was
  // dropped (unseated or self) — a partial burst never errors, it just
  // ships with the accepted subset.
  NO_RECIPIENTS_SEATED: "No recipients seated",

  NOT_IN_ROOM: "Not in room",
  ROOM_NOT_FOUND: "Room not found",
  ROOM_CLOSED: "Room is closed",
  MUSIC_ALREADY_PLAYING: "Music is already playing in this room",
  KICK_FAILED: "Failed to kick user",
  /**
   * Machine-readable code (not a display message) — ADR 0017.
   * FE maps this to the same "blocked for another X" feedback used by
   * the HTTP join gate's `user_blocked` error code.
   */
  ROOM_BLOCKED: "room_blocked",
  /**
   * Machine-readable. Raised
   * when this instance lost the CAS claim for the room and cascade is off,
   * i.e. the joiner was routed here during an owner hand-over (instance
   * refresh). Transient by construction: the owner asserts the pin on its
   * next heartbeat, so the client retries ONCE after a short delay.
   */
  ROOM_HANDOVER: "room_handover",
  /** A private Livestream Room is at its Viewer cap; the ack also carries `cap`. */
  ROOM_FULL: "room_full",

  // Lucky Number — machine-readable, FE maps to copy
  LUCKY_NUMBER_DISABLED: "lucky_number_disabled",
  LUCKY_NUMBER_ROUND_LIVE: "lucky_number_round_live",
  LUCKY_NUMBER_COOLDOWN: "lucky_number_cooldown",
  LUCKY_NUMBER_NOT_ENOUGH_SEATS: "lucky_number_not_enough_seats",
  LUCKY_NUMBER_STATE_UNAVAILABLE: "lucky_number_state_unavailable",
  /** No live round, or `roundId` names a round that is not the live one. */
  LUCKY_NUMBER_NO_ROUND: "lucky_number_no_round",
  /** The round's `endsAt` has passed; the result is being resolved. */
  LUCKY_NUMBER_ROUND_OVER: "lucky_number_round_over",

  // Room Video — machine-readable, FE maps to copy
  VIDEO_PLAYER_DISABLED: "video_player_disabled",
  /** `source.kind='url'` failed the https / ≤ 2048-char rule. */
  VIDEO_SOURCE_INVALID: "video_source_invalid",
  /** The media slot is held by another user; ack `data: { heldBy, userId }`. */
  MEDIA_SLOT_BUSY: "media_slot_busy",

  /** Camera video: flag off, or an edge Room (video never crosses instances). */
  LIVESTREAM_VIDEO_DISABLED: "livestream_video_disabled",
  /** A Livestream event in an Audio Room. */
  NOT_LIVESTREAM_ROOM: "not_livestream_room",
  /** Not the Room owner, or not on Seat 0. */
  NOT_HOST: "not_host",
  /** The Go Live lookup did not answer a clean 200; refused, safe to retry. */
  GO_LIVE_CHECK_FAILED: "go_live_check_failed",

  SEAT_TAKEN: "Seat is already taken",
  SEAT_LOCKED: "Seat is locked",
  SEAT_NOT_LOCKED: "Seat is not locked",
  SEAT_ALREADY_LOCKED: "Seat is already locked",
  SEAT_INVALID: "Invalid seat index",
  NOT_SEATED: "You are not seated",
  USER_NOT_SEATED: "User is not seated",

  MUTE_FAILED: "Failed to mute user",
  UNMUTE_FAILED: "Failed to unmute user",
  VIP_PROTECTED: "User is VIP protected",

  INVITE_CREATE_FAILED: "Failed to create invite",
  INVITE_PENDING: "Invite already pending for this seat",
  NO_INVITE: "No pending invite found",
  CANNOT_INVITE_SELF: "Cannot invite yourself",
  SEAT_OCCUPIED: "Seat is already occupied",

  TRANSPORT_NOT_FOUND: "Transport not found",
  TRANSPORT_LIMIT: "Transport limit reached",
  CONSUMER_NOT_FOUND: "Consumer not found",
  PRODUCER_NOT_FOUND: "Producer not found",
  NOT_PRODUCER_OWNER: "Not your producer",
  CANNOT_CONSUME: "Cannot consume",

  ORIGIN_NOT_ALLOWED: "Origin not allowed",
  AUTH_REQUIRED: "Authentication required",
  INVALID_CREDENTIALS: "Invalid credentials",
  AUTH_FAILED: "Authentication failed",
  AUTH_CHECK_FAILED: "Authorization check failed",
} as const;

export type ErrorCode = (typeof Errors)[keyof typeof Errors];
