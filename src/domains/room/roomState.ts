import type { Redis } from "ioredis";
import { ROOM_UPDATED_VERSION_KEY, VERSION_TTL_SECONDS } from "@src/infrastructure/event-ordering.js";
import type { RoomMode, RoomState } from "./types.js";

export interface StoredRoomState extends RoomState {
  /** Time on the Laravel event that set `isPrivate`. Absent while only a lookup has set it. */
  privateVersionMs?: number;
}

/** Longer than any Room creation, which is what reads the note. */
const LOCK_NOTE_TTL_MS = 60_000;

export class RoomStateRepository {
  private readonly PREFIX = "room:state:";
  /** The last lock or unlock, "1:<version>" or "0:<version>", also for a Room with no state yet. */
  private readonly LOCK_NOTE_PREFIX = "room:lock-note:";
  private readonly TTL = 86400; // 24 hours
  private commandDefined = false;

  constructor(private readonly redis: Redis) {}

  /**
   * Register the Lua script once via defineCommand for EVALSHA caching.
   * Eliminates script recompilation on every call.
   */
  private ensureCommand(): void {
    if (this.commandDefined) return;
    this.redis.defineCommand("adjustParticipants", {
      numberOfKeys: 1,
      lua: `
        local data = redis.call('GET', KEYS[1])
        if not data then return nil end
        local state = cjson.decode(data)
        state.participantCount = math.max(0, state.participantCount + tonumber(ARGV[1]))
        state.lastActivityAt = tonumber(ARGV[2])
        local newState = cjson.encode(state)
        redis.call('SETEX', KEYS[1], tonumber(ARGV[3]), newState)
        return state.participantCount
      `,
    });
    // reconcile participantCount to the authoritative socket-presence
    // count AND refresh the TTL. Update-if-exists only (returns nil if the key is
    // gone) so a heartbeat/leave reconcile that races closeRoom's delete() can
    // NEVER resurrect a zombie room:state key (see delete()'s B-3 note).
    this.redis.defineCommand("reconcileParticipants", {
      numberOfKeys: 1,
      lua: `
        local data = redis.call('GET', KEYS[1])
        if not data then return nil end
        local state = cjson.decode(data)
        state.participantCount = tonumber(ARGV[1])
        redis.call('SETEX', KEYS[1], tonumber(ARGV[2]), cjson.encode(state))
        return state.participantCount
      `,
    });
    // set the Room's interactive↔broadcast mode. Update-if-exists
    // only (returns nil for a missing key) — same zombie-safety contract as
    // reconcileParticipants: a mode write racing closeRoom can never recreate a
    // closed Room's state key. Refreshes the 24h TTL so the write isn't a no-op
    // on liveness bookkeeping. Returns the stored mode, or nil if the key is gone.
    this.redis.defineCommand("setRoomMode", {
      numberOfKeys: 1,
      lua: `
        local data = redis.call('GET', KEYS[1])
        if not data then return nil end
        local state = cjson.decode(data)
        state.mode = ARGV[1]
        redis.call('SETEX', KEYS[1], tonumber(ARGV[2]), cjson.encode(state))
        return state.mode
      `,
    });
    // Update-if-exists, like setRoomMode. The first start wins.
    this.redis.defineCommand("markLiveStarted", {
      numberOfKeys: 1,
      lua: `
        local data = redis.call('GET', KEYS[1])
        if not data then return nil end
        local state = cjson.decode(data)
        if not state.liveStartedAt then
          state.liveStartedAt = tonumber(ARGV[1])
          redis.call('SETEX', KEYS[1], tonumber(ARGV[2]), cjson.encode(state))
        end
        return state.liveStartedAt
      `,
    });
    // Update-if-exists, like setRoomMode. Of two equal times (whole seconds) the later write wins,
    // except the retry of an unlock. The state may have no time and any command can run late, so
    // an unlock is also held against the last room.updated accepted or stored (KEYS[3]).
    this.redis.defineCommand("setRoomPrivate", {
      numberOfKeys: 3,
      lua: `
        local data = redis.call('GET', KEYS[1])
        local state = data and cjson.decode(data)
        local known
        if state then
          known = state.privateVersionMs
        else
          known = tonumber(string.sub(redis.call('GET', KEYS[2]) or '', 3))
        end
        local version = tonumber(ARGV[2])
        local unlock = ARGV[1] == '0'
        local retriedUnlock = unlock and ARGV[3] == '1'
        if retriedUnlock and not version then return 0 end
        local accepted = version and tonumber(redis.call('GET', KEYS[3]) or '')
        if unlock and accepted and accepted > version then return 0 end
        if known and version then
          if known > version then return 0 end
          if known == version and retriedUnlock then return 0 end
        end
        if state then
          state.isPrivate = ARGV[1] == '1'
          state.privateVersionMs = version or known
          redis.call('SETEX', KEYS[1], tonumber(ARGV[4]), cjson.encode(state))
        end
        redis.call('SET', KEYS[2], ARGV[1] .. ':' .. ARGV[2], 'PX', tonumber(ARGV[5]))
        if version and (not accepted or accepted < version) then
          redis.call('SET', KEYS[3], ARGV[2], 'EX', tonumber(ARGV[6]))
        end
        return 1
      `,
    });
    // Update-if-exists. An event handled since the lookup began is newer than its answer. Both
    // times are Redis's own: the command can run long after it was sent. Start unknown: any note
    // wins. TIME after PTTL, so a clock tick between them can only make the note look newer.
    this.redis.defineCommand("setRoomPrivateFromLookup", {
      numberOfKeys: 2,
      lua: `
        local data = redis.call('GET', KEYS[1])
        if not data then return end
        local state = cjson.decode(data)
        state.isPrivate = ARGV[1] == '1'
        local startedAt = tonumber(ARGV[2])
        local noteTtl = tonumber(ARGV[4])
        local note = redis.call('GET', KEYS[2])
        local noteLeft = redis.call('PTTL', KEYS[2])
        local time = redis.call('TIME')
        local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
        if note and (not startedAt or now - (noteTtl - noteLeft) >= startedAt) then
          state.isPrivate = string.sub(note, 1, 1) == '1'
          state.privateVersionMs = tonumber(string.sub(note, 3)) or state.privateVersionMs
        elseif startedAt and now - startedAt >= noteTtl and not state.isPrivate then
          return -- The note of a lock may have expired since: a public answer proves nothing.
        end
        redis.call('SETEX', KEYS[1], tonumber(ARGV[3]), cjson.encode(state))
      `,
    });
    this.commandDefined = true;
  }

  async save(state: RoomState): Promise<void> {
    const key = `${this.PREFIX}${state.id}`;
    await this.redis.setex(key, this.TTL, JSON.stringify(state));
  }

  async get(roomId: string): Promise<StoredRoomState | null> {
    const key = `${this.PREFIX}${roomId}`;
    const data = await this.redis.get(key);
    if (!data) {
      return null;
    }
    const state = JSON.parse(data) as StoredRoomState;
    // legacy state keys written before `mode` existed default to
    // interactive so the controller has a defined starting point.
    state.mode ??= "interactive";
    return state;
  }

  /**
   * Delete room state from Redis.
   *
   * B-3 FIX: Must be called AFTER all adjustParticipantCount() calls are complete.
   * The Lua script in adjustParticipants safely returns nil when the key is absent,
   * so a concurrent adjust after delete is a no-op (not a zombie resurrection).
   * However, callers must NOT call adjustParticipantCount after delete to avoid
   * re-creating the key via SETEX in a theoretical race window.
   */
  async delete(roomId: string): Promise<void> {
    const key = `${this.PREFIX}${roomId}`;
    await this.redis.del(key);
  }

  /** Atomic increment of participant count (EVALSHA-cached) */
  async adjustParticipantCount(
    roomId: string,
    delta: number,
  ): Promise<number | null> {
    const key = `${this.PREFIX}${roomId}`;
    this.ensureCommand();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (this.redis as any).adjustParticipants(
      key,
      delta.toString(),
      Date.now().toString(),
      this.TTL.toString(),
    );

    return result as number | null;
  }

  /**
   * set participantCount to an authoritative absolute value (the
   * real socket-presence count) and refresh the 24h TTL — used by the presence
   * reconcile path. Returns the new count, or null if the room:state key no
   * longer exists (never re-creates it — see the Lua note in ensureCommand).
   */
  async reconcileParticipantCount(
    roomId: string,
    count: number,
  ): Promise<number | null> {
    const key = `${this.PREFIX}${roomId}`;
    this.ensureCommand();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (this.redis as any).reconcileParticipants(
      key,
      count.toString(),
      this.TTL.toString(),
    );

    return result as number | null;
  }

  /**
   * persist the Room's interactive↔broadcast mode. Update-if-exists
   * only — returns the stored mode, or null if the room:state key no longer
   * exists (never re-creates it).
   */
  async setMode(roomId: string, mode: RoomMode): Promise<RoomMode | null> {
    const key = `${this.PREFIX}${roomId}`;
    this.ensureCommand();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (this.redis as any).setRoomMode(
      key,
      mode,
      this.TTL.toString(),
    );

    return result as RoomMode | null;
  }

  /**
   * False = not stored: a newer lock or unlock is, or this unlock may be outdated.
   * `versionMs` null = the event had no time.
   */
  async setPrivate(
    roomId: string,
    isPrivate: boolean,
    versionMs: number | null = null,
    isRetry = false,
  ): Promise<boolean> {
    this.ensureCommand();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (this.redis as any).setRoomPrivate(
      `${this.PREFIX}${roomId}`,
      `${this.LOCK_NOTE_PREFIX}${roomId}`,
      ROOM_UPDATED_VERSION_KEY(roomId),
      isPrivate ? "1" : "0",
      versionMs === null ? "" : versionMs.toString(),
      isRetry ? "1" : "0",
      this.TTL.toString(),
      LOCK_NOTE_TTL_MS.toString(),
      VERSION_TTL_SECONDS.toString(),
    );

    return result !== 0;
  }

  /** The clock of the Redis that holds the notes; a box's own clock can differ from it. */
  async clockMs(): Promise<number> {
    const [seconds, micros] = await this.redis.time();
    return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
  }

  /** `lookupStartedAtMs` is `clockMs()` from before Laravel was asked; null = unknown. */
  async setPrivateFromLookup(
    roomId: string,
    isPrivate: boolean,
    lookupStartedAtMs: number | null,
  ): Promise<void> {
    this.ensureCommand();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (this.redis as any).setRoomPrivateFromLookup(
      `${this.PREFIX}${roomId}`,
      `${this.LOCK_NOTE_PREFIX}${roomId}`,
      isPrivate ? "1" : "0",
      lookupStartedAtMs === null ? "" : lookupStartedAtMs.toString(),
      this.TTL.toString(),
      LOCK_NOTE_TTL_MS.toString(),
    );
  }

  /** Returns the stored start, which can be an earlier one; null when the Room's state is gone. */
  async markLiveStarted(roomId: string, startedAt: number): Promise<number | null> {
    const key = `${this.PREFIX}${roomId}`;
    this.ensureCommand();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (this.redis as any).markLiveStarted(
      key,
      startedAt.toString(),
      this.TTL.toString(),
    );

    return result as number | null;
  }
}
