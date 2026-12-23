/**
 * User Room Repository - Redis-backed userId → roomId tracking
 *
 * Tracks which room a user is currently in, used by the "Track" feature.
 */
import type { Redis } from "ioredis";
import type { Logger } from "@src/infrastructure/logger.js";
import { recordRedisDegradation } from "@src/shared/redis-degradation.js";

const USER_ROOM_KEY = (userId: number) => `user:${userId}:room`;

// TTL for room entries (24 hours - cleanup for stale entries)
const ROOM_TTL_SECONDS = 86400;

// One step on purpose: a GET and then a DEL would drop a Room written in between.
const CLEAR_IF_ROOM_LUA = `
  if redis.call('get', KEYS[1]) == ARGV[1] then
    return redis.call('del', KEYS[1])
  end
  return 0
`;

export class UserRoomRepository {
  constructor(
    private readonly redis: Redis,
    private readonly logger: Logger,
  ) {}

  /**
   * Uses TTL to auto-expire in case disconnect doesn't fire (abnormal disconnect)
   */
  async setUserRoom(userId: number, roomId: string): Promise<boolean> {
    try {
      const key = USER_ROOM_KEY(userId);
      // If user remains in room, this gets refreshed on rejoin/reconnect
      await this.redis.setex(key, ROOM_TTL_SECONDS, roomId);
      this.logger.debug({ userId, roomId }, "User room set");
      return true;
    } catch (err) {
      recordRedisDegradation("user-room", "write");
      this.logger.error({ err, userId, roomId }, "Failed to set user room");
      return false;
    }
  }

  /**
   * Clears the entry only while it still names `roomId`: the user may already be in
   * another Room. True when it was cleared.
   */
  async clearUserRoom(userId: number, roomId: string): Promise<boolean> {
    try {
      const key = USER_ROOM_KEY(userId);
      const cleared = (await this.redis.eval(CLEAR_IF_ROOM_LUA, 1, key, roomId)) === 1;
      this.logger.debug(
        { userId, roomId },
        cleared ? "User room cleared" : "User room kept: it does not name this Room",
      );
      return cleared;
    } catch (err) {
      recordRedisDegradation("user-room", "delete");
      this.logger.error({ err, userId, roomId }, "Failed to clear user room");
      return false;
    }
  }

  async getUserRoom(userId: number): Promise<string | null> {
    try {
      const key = USER_ROOM_KEY(userId);
      return await this.redis.get(key);
    } catch (err) {
      recordRedisDegradation("user-room", "read");
      this.logger.error({ err, userId }, "Failed to get user room");
      return null;
    }
  }
}
