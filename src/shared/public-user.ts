import type { User } from "@src/auth/types.js";

export type PublicUser = Pick<
  User,
  | "id"
  | "name"
  | "signature"
  | "avatar"
  | "frame_id"
  | "chat_bubble_id"
  | "entry_animation_id"
  | "data_card_id"
  | "mice_wave_id"
  | "slides_id"
  | "gender"
  | "country"
  | "wealth_xp"
  | "charm_xp"
  | "vip_level"
  | "date_of_birth"
  | "equipped_badges"
>;

// Pick, never spread: `User` also holds email, phone, coins and diamonds.
export function publicUser(user: User): PublicUser {
  return {
    id: user.id,
    name: user.name,
    signature: user.signature,
    avatar: user.avatar,
    frame_id: user.frame_id,
    chat_bubble_id: user.chat_bubble_id,
    entry_animation_id: user.entry_animation_id,
    data_card_id: user.data_card_id,
    mice_wave_id: user.mice_wave_id,
    slides_id: user.slides_id,
    gender: user.gender,
    country: user.country,
    wealth_xp: user.wealth_xp,
    charm_xp: user.charm_xp,
    // `socket.data` read from another instance is cast to `User`, not parsed again.
    vip_level: user.vip_level ?? 0,
    date_of_birth: user.date_of_birth ?? null,
    equipped_badges: user.equipped_badges ?? [],
  };
}
