// Like token.mjs, but the payload carries a realistic profile so participant
// entries in the room:join ack are real-user sized. Deterministic from userId:
// the same id always mints the same profile, so two runs measure the same bytes.
// Every field satisfies UserSchema (src/auth/types.ts).

import { createHmac } from 'node:crypto';

const b64url = (buf) =>
  Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function rng(seed) {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FIRST = ['Aarav', 'Priya', 'Rohan', 'Ananya', 'Vikram', 'Neha', 'Kabir', 'Isha', 'Arjun', 'Meera', 'Zoya', 'Dev'];
const LAST = ['Sharma', 'Verma', 'Khan', 'Patel', 'Singh', 'Gupta', 'Nair', 'Reddy', 'Mehta', 'Joshi'];
const WORDS = ['music', 'late night', 'good vibes', 'chai lover', 'singing', 'poetry', 'gaming', 'dil se', 'travel', 'friends'];
const COUNTRIES = ['IN', 'IN', 'IN', 'PK', 'BD', 'AE', 'SA', 'NP'];

export function mintProfileToken(secret, userId, { ttlSeconds = 6 * 3600 } = {}) {
  const r = rng(userId * 2654435761);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const int = (lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
  const maybe = (hi) => (r() < 0.6 ? int(1, hi) : null);

  let name = `${pick(FIRST)} ${pick(LAST)}`.slice(0, 16);
  while (name.length < 12) name += int(0, 9);

  const signature = `${pick(WORDS)} | ${pick(WORDS)} | ${pick(WORDS)} | live on Flylive`.slice(0, 40).padEnd(40, '.');

  const avatarPrefix = `https://cdn.flyliveapp.com/uploads/avatars/${int(2024, 2026)}/${String(int(1, 12)).padStart(2, '0')}/`;
  const avatar = `${avatarPrefix}${(userId.toString(16) + 'a1b2c3d4e5f60718293a4b5c6d7e8f90').repeat(3)}`.slice(0, 91) + '.jpg';

  const badgeCount = int(2, 3);
  const equipped_badges = Array.from({ length: badgeCount }, (_, i) => {
    const badge_id = int(1, 120);
    return { slot_position: i + 1, badge_id, image_url: `https://cdn.flyliveapp.com/badges/badge_${badge_id}_v2.png` };
  });

  const vip_level = int(0, 8);
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    id: userId,
    name,
    signature,
    avatar,
    frame_id: maybe(60),
    chat_bubble_id: maybe(40),
    entry_animation_id: maybe(40),
    data_card_id: maybe(30),
    mice_wave_id: maybe(30),
    slides_id: maybe(20),
    gender: int(1, 2),
    country: pick(COUNTRIES),
    date_of_birth: `${int(1980, 2005)}-${String(int(1, 12)).padStart(2, '0')}-${String(int(1, 28)).padStart(2, '0')}`,
    wealth_xp: String(int(0, 5_000_000)),
    charm_xp: String(int(0, 5_000_000)),
    vip_level,
    level: int(1, 80),
    is_vip: vip_level > 0,
    equipped_badges,
    iat: now,
    exp: now + ttlSeconds,
  };

  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(createHmac('sha256', secret).update(`${header}.${body}`).digest());
  return `${header}.${body}.${sig}`;
}
