import { describe, expect, it } from "vitest";
import { UserSchema } from "@src/auth/types.js";
import { publicUser } from "@src/shared/public-user.js";

const BADGE = { slot_position: 1, badge_id: 11, image_url: "https://cdn.example.com/b.png" };

const shown = {
  id: 7,
  name: "Ayesha",
  signature: "hello",
  avatar: "https://cdn.example.com/7.jpg",
  frame_id: 1,
  chat_bubble_id: 2,
  entry_animation_id: 3,
  data_card_id: 4,
  mice_wave_id: 5,
  slides_id: 6,
  gender: 2,
  country: "PK",
  wealth_xp: "1200",
  charm_xp: "340",
  vip_level: 3,
  date_of_birth: "1999-04-02",
  equipped_badges: [BADGE],
};

const user = UserSchema.parse({
  ...shown,
  email: "7@example.com",
  phone: "+920000000000",
  coins: "999",
  diamonds: "55",
  is_vip: true,
  level: 12,
});

describe("publicUser", () => {
  it("gives what other users may see and nothing else", () => {
    expect(publicUser(user)).toStrictEqual(shown);
  });

  it("fills vip_level, date_of_birth and equipped_badges for a user object that lacks them", () => {
    const { vip_level: _v, date_of_birth: _d, equipped_badges: _b, ...partial } = user;

    expect(publicUser(partial as never)).toStrictEqual({
      ...shown,
      vip_level: 0,
      date_of_birth: null,
      equipped_badges: [],
    });
  });
});
