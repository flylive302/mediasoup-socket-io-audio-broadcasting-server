/**
 * Room Registry — Redis-backed origin ownership tracker
 *
 * Tracks which instance is the origin for each room (CAS ownership) so
 * single-instance-per-room routing is safe across restarts.
 *
 * the cross-edge load-balancing surface (registerEdge /
 * updateListenerCount / getTotalListeners / findBestInstance) was dead code —
 * never called by any live path, writing garbage `listenerCount` data. It has
 * been removed. Cascade multi-edge routing is a deferred, scale-gated project;
 * if revived, the LB layer must be rebuilt from scratch — see CASCADE.md.
 *
 * Redis key schema:
 *   cascade:room:{roomId}:owner   → string instanceId (short-TTL CAS claim)
 *   cascade:room:{roomId}:origin  → JSON string { instanceId, ip, port, listenerCount }
 *   cascade:room:{roomId}:edges   → Hash { [instanceId]: JSON } (edge-dereg only)
 */
import type { Redis } from "ioredis";
import type { Logger } from "@src/infrastructure/logger.js";

export interface InstanceInfo {
  instanceId: string;
  ip: string;
  port: number;
  listenerCount: number;
}

const KEY_PREFIX = "cascade:room:";
const TTL_SECONDS = 86_400; // 24 hours — origin info key (matches RoomStateRepository)

/**
 * the ownership CAS key uses a SHORT TTL refreshed by a heartbeat. A 24h
 * TTL meant an origin SIGKILL/OOM made every room it hosted un-claimable for
 * 24 hours. With a 90s TTL + ~30s heartbeat (RoomManager.startOwnershipHeartbeat),
 * a crashed origin's rooms self-recover within ~90s.
 */
const OWNER_TTL_SECONDS = 90;

/**
 * short in-memory cache for `isOwner` reads. One heartbeat tick
 * can fan out into several ownership checks (the heartbeat gate itself, then the
 * BroadcastPublishController belt-and-suspenders re-check at spawn). A few-second
 * cache collapses those into one Redis GET while staying far shorter than the
 * 90s CAS TTL, so a transferred claim is reflected well within a hysteresis
 * window. Both owner and non-owner results are cached.
 */
const OWNER_CACHE_MS = 5_000;

/**
 * what a refresh actually did, so the holder can react.
 *   "held"      — claim still ours; TTL extended.
 *   "reclaimed" — key had expired with NO rival claim; atomically re-taken.
 *   "lost"      — someone else holds the claim (or it expired and reclaim was
 *                 not allowed). The caller must stop acting as origin.
 */
export type RefreshResult = "held" | "reclaimed" | "lost";

export interface ClaimResult {
  won: boolean;
  /** The instanceId currently holding ownership (self if won, otherwise existing owner). */
  owner: string;
}

export interface ReleaseResult {
  rooms: number;
  released: number;
  /** Commands Redis refused; claims that name another box count in neither. */
  failed: number;
}

export class RoomRegistry {
  /** roomId → cached owner read (see OWNER_CACHE_MS). */
  private readonly ownerCache = new Map<
    string,
    { owner: string | null; expiresAt: number }
  >();

  constructor(
    private readonly redis: Redis,
    private readonly logger: Logger,
  ) {}

  /**
   * SETNX-based: only one instance ever wins for a given roomId. The TTL
   * acts as orphan recovery — if the owning instance dies without releasing,
   * another instance can claim after expiry.
   *
   * Stored separately from registerOrigin's InstanceInfo so the claim is
   * cheap (string SET) and the full info is only written after the cluster
   * is fully initialized. Edges that lose the claim must poll getOrigin()
   * to wait for the winner's cluster to come up.
   */
  async claimOwnership(
    roomId: string,
    instanceId: string,
  ): Promise<ClaimResult> {
    const key = `${KEY_PREFIX}${roomId}:owner`;
    const claim = () =>
      this.redis.set(key, instanceId, "EX", OWNER_TTL_SECONDS, "NX");
    let set = await claim();
    let holder = set === "OK" ? instanceId : await this.redis.get(key);
    if (holder === null) {
      // The holder gave the claim up between the two commands. Without a second try this
      // box would serve the Room with no claim, and the next join would evict it.
      set = await claim();
      holder = set === "OK" ? instanceId : await this.redis.get(key);
    }

    if (set === "OK") {
      this.logger.debug(
        { roomId, instanceId },
        "RoomRegistry: ownership claimed",
      );
      return { won: true, owner: instanceId };
    }

    const currentOwner = holder ?? instanceId;
    this.logger.debug(
      { roomId, instanceId, currentOwner },
      "RoomRegistry: ownership claim lost",
    );
    return { won: false, owner: currentOwner };
  }

  /**
   * Read the current CAS owner of a room WITHOUT claiming it. Returns the owning
   * instanceId, or null if the ownership key is unset/expired. Used by the join
   * handler to validate that a pre-existing local cluster is backed by real
   * ownership (origin) and is not a ghost left by an incomplete edge teardown.
   */
  async getOwner(roomId: string): Promise<string | null> {
    return this.redis.get(`${KEY_PREFIX}${roomId}:owner`);
  }

  /**
   * Backed by a short cache (OWNER_CACHE_MS) so the multiple ownership checks a
   * single heartbeat tick triggers (the mode-eval gate + the broadcast spawn
   * re-check) collapse to one Redis GET. The result is conservative-by-design:
   * callers gate split-brain-prone work (mode flips, FFmpeg spawn) on a `true`,
   * so a briefly-stale `false` only delays — never duplicates — that work.
   */
  async isOwner(roomId: string, instanceId: string): Promise<boolean> {
    const now = Date.now();
    const cached = this.ownerCache.get(roomId);
    if (cached && cached.expiresAt > now) {
      return cached.owner === instanceId;
    }
    const owner = await this.getOwner(roomId);
    this.ownerCache.set(roomId, { owner, expiresAt: now + OWNER_CACHE_MS });
    return owner === instanceId;
  }

  /**
   * refresh the short-TTL ownership claim. Called both on room activity
   * (join) and by RoomManager's periodic heartbeat so an idle but live origin
   * keeps its claim, while a crashed origin's claim expires in ≤OWNER_TTL_SECONDS.
   *
   * the old Lua was a pure no-op once the key
   * expired — an owner that ever missed 90s (GC pause, Redis blip, CPU
   * saturation) never re-established its claim, kept its local cluster, and
   * silently stopped being origin. With `allowReclaim`, an expired-but-unclaimed
   * key is atomically re-taken in the same script (Redis serializes evals, so
   * two racing reclaimers can't both win). A key held by a RIVAL is never
   * touched — that is reported as "lost" and the caller must step down.
   * `allowReclaim` stays false for callers that merely hold a room without
   * owning it (cascade edges, the join-path courtesy refresh).
   */
  async refreshOwnership(
    roomId: string,
    instanceId: string,
    opts?: { allowReclaim?: boolean },
  ): Promise<RefreshResult> {
    const key = `${KEY_PREFIX}${roomId}:owner`;
    const result = await this.redis.eval(
      `
      local cur = redis.call('GET', KEYS[1])
      if cur == ARGV[1] then
        redis.call('EXPIRE', KEYS[1], ARGV[2])
        return 1
      end
      if (not cur) and ARGV[3] == '1' then
        redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
        return 2
      end
      return 0
      `,
      1,
      key,
      instanceId,
      OWNER_TTL_SECONDS.toString(),
      opts?.allowReclaim ? "1" : "0",
    );

    if (result === 2) {
      // Drop the cached read so isOwner reflects the reclaim immediately —
      // a stale cached "false" here would suppress origin duties for up to
      // OWNER_CACHE_MS after the self-heal.
      this.ownerCache.delete(roomId);
      this.logger.warn(
        { roomId, instanceId },
        "RoomRegistry: expired ownership claim reclaimed (owner stalled past TTL with no rival)",
      );
      return "reclaimed";
    }
    return result === 1 ? "held" : "lost";
  }

  /**
   * Give up this box's claims so another box can win them before the TTL ends.
   * One key per eval: a multi-key script would break on a clustered Redis.
   */
  async releaseOwnership(
    roomIds: string[],
    instanceId: string,
  ): Promise<ReleaseResult> {
    if (roomIds.length === 0) return { rooms: 0, released: 0, failed: 0 };

    const pipeline = this.redis.pipeline();
    for (const roomId of roomIds) {
      pipeline.eval(
        `
        if redis.call('GET', KEYS[1]) == ARGV[1] then
          return redis.call('DEL', KEYS[1])
        end
        return 0
        `,
        1,
        `${KEY_PREFIX}${roomId}:owner`,
        instanceId,
      );
    }
    // exec() resolves even when commands fail: each reply carries its own error.
    const replies = (await pipeline.exec()) ?? [];
    for (const roomId of roomIds) this.ownerCache.delete(roomId);

    const errors = replies.flatMap(([err]) => (err ? [err] : []));
    if (errors.length > 0) {
      this.logger.warn(
        { err: errors[0], instanceId, failed: errors.length },
        "RoomRegistry: some ownership claims could not be released",
      );
    }
    return {
      rooms: roomIds.length,
      released: replies.filter(([, deleted]) => deleted === 1).length,
      failed: errors.length,
    };
  }

  /**
   * Register this instance as origin for a room (call AFTER cluster is initialized).
   *
   * previously a blind SETEX that reset `listenerCount` to whatever the
   * caller passed (always 0) on EVERY join, clobbering any prior value. Now it
   * preserves an existing `listenerCount` if the origin key already exists.
   * Non-atomic read-merge is acceptable: with the cross-edge LB layer removed
   * there is no concurrent `listenerCount` writer.
   */
  async registerOrigin(roomId: string, info: InstanceInfo): Promise<void> {
    const key = `${KEY_PREFIX}${roomId}:origin`;
    let listenerCount = info.listenerCount;
    const existing = await this.redis.get(key);
    if (existing) {
      try {
        const prev = JSON.parse(existing) as Partial<InstanceInfo>;
        if (typeof prev.listenerCount === "number") {
          listenerCount = prev.listenerCount;
        }
      } catch {
        // Corrupt prior value — fall through and overwrite with fresh info.
      }
    }
    await this.redis.setex(
      key,
      TTL_SECONDS,
      JSON.stringify({ ...info, listenerCount }),
    );
    this.logger.debug(
      { roomId, instanceId: info.instanceId },
      "RoomRegistry: origin registered",
    );
  }

  async getOrigin(roomId: string): Promise<InstanceInfo | null> {
    const key = `${KEY_PREFIX}${roomId}:origin`;
    const data = await this.redis.get(key);
    return data ? (JSON.parse(data) as InstanceInfo) : null;
  }

  // registerEdge removed (dead code — edges hash was never written by
  // any live path). getEdges/removeEdge retained only for the cascade
  // edge-deregistration endpoint; they operate on a never-populated hash while
  // cascade is disabled. See CASCADE.md.

  async removeEdge(roomId: string, instanceId: string): Promise<void> {
    const key = `${KEY_PREFIX}${roomId}:edges`;
    await this.redis.hdel(key, instanceId);
    this.logger.debug({ roomId, instanceId }, "RoomRegistry: edge removed");
  }

  async getEdges(roomId: string): Promise<InstanceInfo[]> {
    const key = `${KEY_PREFIX}${roomId}:edges`;
    const hash = await this.redis.hgetall(key);
    return Object.values(hash).map((v) => JSON.parse(v) as InstanceInfo);
  }

  /**
   * drop only the cached ownership read for a room — no CAS DEL.
   * For the `evictLocalRoom` ghost/edge-drop path, which intentionally does NOT
   * release the CAS owner key (that belongs to the real origin) but must still
   * not leak a stale cache entry for a room this instance no longer holds.
   */
  forgetOwnerCache(roomId: string): void {
    this.ownerCache.delete(roomId);
  }

  /** Remove all registry data for a room (origin info, edges, AND ownership claim). */
  async cleanup(roomId: string): Promise<void> {
    const ownerKey = `${KEY_PREFIX}${roomId}:owner`;
    const originKey = `${KEY_PREFIX}${roomId}:origin`;
    const edgesKey = `${KEY_PREFIX}${roomId}:edges`;
    await this.redis.del(ownerKey, originKey, edgesKey);
    // drop the cached ownership read so a re-opened room with the
    // same id can't transiently read this instance as owner from a stale entry.
    this.ownerCache.delete(roomId);
    this.logger.debug({ roomId }, "RoomRegistry: room cleaned up");
  }
}
