import { describe, it, expect } from "vitest";
import {
  chatMessageSchema,
  audioProduceSchema,
  transportCreateSchema,
  joinRoomSchema,
  profileSyncSchema,
  livestreamViewersSchema,
  videoPauseSchema,
  videoResumeSchema,
} from "@src/socket/schemas.js";

describe("Message Schemas", () => {
  it("validates correct chat message", () => {
    const payload = {
      roomId: "123e4567-e89b-12d3-a456-426614174000",
      content: "Hello World",
      type: "text",
    };
    const result = chatMessageSchema.safeParse(payload);
    expect(result.success).toBe(true);
  });

  it("rejects invalid chat message (too long)", () => {
    const payload = {
      roomId: "123e4567-e89b-12d3-a456-426614174000",
      content: "a".repeat(501),
    };
    const result = chatMessageSchema.safeParse(payload);
    expect(result.success).toBe(false);
  });

  it("rejects empty content", () => {
    const payload = {
      roomId: "123e4567-e89b-12d3-a456-426614174000",
      content: "",
    };
    const result = chatMessageSchema.safeParse(payload);
    expect(result.success).toBe(false);
  });

  it("defaults type to 'text' when omitted", () => {
    const result = chatMessageSchema.safeParse({
      roomId: "123",
      content: "hi",
    });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.type).toBe("text");
  });

  it("rejects invalid chat message type", () => {
    const result = chatMessageSchema.safeParse({
      roomId: "123",
      content: "hi",
      type: "html",
    });
    expect(result.success).toBe(false);
  });
});

describe("Transport Schemas", () => {
  it("validates transport creation", () => {
    const payload = {
      type: "producer",
      roomId: "123e4567-e89b-12d3-a456-426614174000",
    };
    const result = transportCreateSchema.safeParse(payload);
    expect(result.success).toBe(true);
  });

  it("rejects invalid transport type", () => {
    const payload = {
      type: "invalid",
      roomId: "123e4567-e89b-12d3-a456-426614174000",
    };
    const result = transportCreateSchema.safeParse(payload);
    expect(result.success).toBe(false);
  });
});

describe("Audio Schemas", () => {
  it("validates audio produce", () => {
    const payload = {
      roomId: "123e4567-e89b-12d3-a456-426614174000",
      transportId: "123e4567-e89b-12d3-a456-426614174001",
      kind: "audio",
      rtpParameters: { codecs: [] },
    };
    const result = audioProduceSchema.safeParse(payload);
    expect(result.success).toBe(true);
  });

  // dj-talk-over/01: a produce without `source` (pre-feature clients) must
  // keep working and default to "mic".
  it("defaults source to 'mic' when omitted (compat)", () => {
    const payload = {
      roomId: "123e4567-e89b-12d3-a456-426614174000",
      transportId: "123e4567-e89b-12d3-a456-426614174001",
      kind: "audio",
      rtpParameters: { codecs: [] },
    };
    const result = audioProduceSchema.safeParse(payload);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.source).toBe("mic");
    }
  });

  it("accepts an explicit 'music' source", () => {
    const payload = {
      roomId: "123e4567-e89b-12d3-a456-426614174000",
      transportId: "123e4567-e89b-12d3-a456-426614174001",
      kind: "audio",
      rtpParameters: { codecs: [] },
      source: "music",
    };
    const result = audioProduceSchema.safeParse(payload);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.source).toBe("music");
    }
  });

  it("rejects an invalid source value", () => {
    const payload = {
      roomId: "123e4567-e89b-12d3-a456-426614174000",
      transportId: "123e4567-e89b-12d3-a456-426614174001",
      kind: "audio",
      rtpParameters: { codecs: [] },
      source: "video",
    };
    const result = audioProduceSchema.safeParse(payload);
    expect(result.success).toBe(false);
  });
});

describe("Room Schemas", () => {
  it("joinRoomSchema rejects empty roomId", () => {
    const payload = { roomId: "" };
    const result = joinRoomSchema.safeParse(payload);
    expect(result.success).toBe(false);
  });

  it("joinRoomSchema accepts valid roomId", () => {
    const payload = { roomId: "123" };
    const result = joinRoomSchema.safeParse(payload);
    expect(result.success).toBe(true);
  });
});

// platform-security 04: the profile-sync payload is the largest legitimate
// socket message in the app. Its string fields were unbounded in the server's
// own schema — bounded only because the frontend echoed Laravel-validated
// values, which a modified client is free not to do.
describe("Profile sync schema — string bounds (platform-security 04)", () => {
  const validBadge = { slot_position: 1, badge_id: 7, image_url: "https://cdn.example/b.png" };

  function profile(overrides: Record<string, unknown>) {
    return { profile: { name: "Ada", signature: "hi", avatar: "https://cdn.example/a.png", ...overrides } };
  }

  it("accepts a fully populated, max-length profile", () => {
    const result = profileSyncSchema.safeParse(
      profile({
        name: "a".repeat(255),
        // 255, not 100: Laravel's registration and account-restore paths both
        // allow 255, so real users can already have one that long.
        signature: "b".repeat(255),
        equipped_badges: Array.from({ length: 12 }, (_, i) => ({ ...validBadge, slot_position: i })),
      }),
    );
    expect(result.success).toBe(true);
  });

  it("rejects an over-length name", () => {
    const result = profileSyncSchema.safeParse(profile({ name: "a".repeat(256) }));
    expect(result.success).toBe(false);
  });

  it("rejects an over-length signature", () => {
    const result = profileSyncSchema.safeParse(profile({ signature: "b".repeat(256) }));
    expect(result.success).toBe(false);
  });

  it("rejects an over-length avatar URL", () => {
    const result = profileSyncSchema.safeParse(profile({ avatar: "https://cdn.example/" + "c".repeat(2048) }));
    expect(result.success).toBe(false);
  });

  it("rejects an over-length badge image URL", () => {
    const result = profileSyncSchema.safeParse(
      profile({ equipped_badges: [{ ...validBadge, image_url: "d".repeat(2049) }] }),
    );
    expect(result.success).toBe(false);
  });

  it("still accepts a null badge image URL", () => {
    const result = profileSyncSchema.safeParse(
      profile({ equipped_badges: [{ ...validBadge, image_url: null }] }),
    );
    expect(result.success).toBe(true);
  });
});

describe("Profile sync schema — XP and gender are dropped, never fatal", () => {
  function parsedProfile(fields: Record<string, unknown>) {
    const result = profileSyncSchema.safeParse({ profile: { name: "Ada", ...fields } });
    expect(result.success).toBe(true);
    return result.success ? result.data.profile : {};
  }

  it.each([
    ["a whole number (JWT form)", "1234"],
    ["Laravel's decimal:4 form", "1234.0000"],
    ["15 integer digits", "9".repeat(15)],
    ["15 integer digits with 4 decimals", `${"9".repeat(15)}.9999`],
  ])("keeps XP sent as %s", (_label, xp) => {
    expect(parsedProfile({ wealth_xp: xp, charm_xp: xp })).toEqual({
      name: "Ada",
      wealth_xp: xp,
      charm_xp: xp,
    });
  });

  it.each([
    ["16 integer digits", "9".repeat(16)],
    ["5 decimals", "1.00000"],
    ["negative", "-5"],
    ["empty", ""],
    ["exponent", "1e9"],
    ["a number, not a string", 1234],
    ["text", "lots-of-xp"],
  ])("drops XP that is %s and keeps the rest", (_label, xp) => {
    const profile = parsedProfile({ wealth_xp: xp, charm_xp: "5" });
    expect(profile).toEqual({ name: "Ada", charm_xp: "5" });
    expect(profile).not.toHaveProperty("wealth_xp");
  });

  it("strips a client-sent vip_level", () => {
    expect(parsedProfile({ vip_level: 9 })).not.toHaveProperty("vip_level");
  });

  it.each([1, 4])("keeps gender %s", (gender) => {
    expect(parsedProfile({ gender })).toEqual({ name: "Ada", gender });
  });

  it.each([0, 5, "1", "male", null])("drops gender %s", (gender) => {
    expect(parsedProfile({ gender })).not.toHaveProperty("gender");
  });

  it("still passes an explicit null cosmetic id through (unequip)", () => {
    expect(parsedProfile({ frame_id: null })).toEqual({ name: "Ada", frame_id: null });
  });
});

describe("livestreamViewersSchema", () => {
  it.each([{}, { cursor: "1" }, { cursor: "9007199254740991" }])("accepts %j", (extra) => {
    expect(livestreamViewersSchema.safeParse({ roomId: "7", ...extra }).success).toBe(true);
  });

  it.each(["", "0", "-1", "+5", "1.5", "1e3", "0x10", " 5", "5\n", "05", "abc", "9007199254740992", 5, null])(
    "refuses cursor %j",
    (cursor) => {
      expect(livestreamViewersSchema.safeParse({ roomId: "7", cursor }).success).toBe(false);
    },
  );

  it("refuses a missing roomId", () => {
    expect(livestreamViewersSchema.safeParse({}).success).toBe(false);
  });
});

describe.each([
  ["videoPauseSchema", videoPauseSchema],
  ["videoResumeSchema", videoResumeSchema],
])("%s", (_name, schema) => {
  it("takes a roomId and nothing more", () => {
    expect(schema.safeParse({ roomId: "7" })).toEqual({ success: true, data: { roomId: "7" } });
  });

  it.each([{}, { roomId: "" }, { roomId: 7 }, null])("refuses %j", (payload) => {
    expect(schema.safeParse(payload).success).toBe(false);
  });
});
