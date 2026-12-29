import {
  createHandler,
  type HandlerResult,
} from "@src/shared/handler.utils.js";
import { joinRoomSchema } from "@src/socket/schemas.js";
import { config } from "@src/config/index.js";
import { logger } from "@src/infrastructure/logger.js";
import { reactError } from "@src/shared/react-error.js";
import { emitToRoom } from "@src/shared/room-emit.js";
import { getMusicPlayerState } from "@src/domains/audio-player/index.js";
import { ActiveAppSlidesRepository } from "@src/domains/slide/index.js";
import {
  leaveOtherRooms,
  runNewestJoin,
  undoAbandonedJoin,
} from "@src/domains/room/leave-other-rooms.js";
import { performRoomLeave } from "@src/domains/room/room-leave.js";
import { runRoomOp, setEnteredBy, type RoomOp } from "@src/domains/room/room-op-queue.js";
import { fetchSocketsSafe } from "@src/shared/fetch-sockets-safe.js";
import { RoomBlockRepository } from "@src/domains/room/room-block.repository.js";
import { Errors } from "@src/shared/errors.js";
import { ensureWarm } from "@src/domains/gift/balanceSync.js";
import { readLuckyNumberSnapshot } from "@src/domains/lucky-number/index.js";
import { getVideoPlayerState } from "@src/domains/video-player/index.js";
import {
  livestreamJoinView,
  type LivestreamJoinView,
} from "@src/domains/livestream-video/livestream-join.js";
import { admitViewer, tierPlacesViewers } from "@src/domains/livestream-video/hls/admit-viewer.js";
import { announceLivestreamEntry } from "@src/domains/livestream-video/livestream-entry.js";
import {
  assertRoomHasPlace,
  RoomFullError,
} from "@src/domains/livestream-video/livestream-room-cap.gate.js";
import {
  resolveJoinerRoomRole,
  roomRoleFor,
  type RoomRole,
} from "@src/domains/room/room-role.js";
import type { Socket } from "socket.io";
import type { AppContext } from "@src/context.js";
import type { RoomMediaCluster } from "@src/domains/media/roomMediaCluster.js";
import type { z } from "zod";

type JoinPayload = z.input<typeof joinRoomSchema>;

// GATE
/**
 * ADR 0017: single Redis `TTL` read on the mirror written
 * by the Laravel block/unblock fanout. Pure w.r.t. the caller (no mutation)
 * — non-blocked joins pay exactly this one extra read; blocked joins are
 * rejected before any cluster/seat work runs, carrying remaining-time
 * feedback (the same read that proves existence also yields the TTL, so
 * this stays a single round trip). A Redis failure applies the configured
 * fail-policy inside `RoomBlockRepository.getStatus` — `ROOM_BLOCK_FAIL_OPEN`,
 * default true, which degrades to "not blocked" exactly as before, so a mirror
 * outage never locks a legitimate joiner out (platform-security 06 made this a
 * deploy-time choice; it was hardcoded). Laravel's HTTP gate remains
 * authoritative under either setting.
 */
async function getJoinBlockStatus(
  roomId: string,
  userId: number,
  context: AppContext,
): Promise<{
  blocked: boolean;
  permanent: boolean;
  remainingSeconds: number | null;
}> {
  const roomBlockRepo = new RoomBlockRepository(context.redis, logger);
  return roomBlockRepo.getStatus(roomId, userId);
}

/**
 * this instance lost the CAS claim and cascade is off — the
 * joiner was routed here mid hand-over (instance refresh). Distinct class so
 * the handler answers `Errors.ROOM_HANDOVER` (client retries once) instead of
 * the generic INTERNAL_ERROR + Sentry exception.
 */
export class RoomHandoverError extends Error {}

/** Serving a Room that is moving to another box would win its claim back. */
function assertNotMovingAway(roomId: string, { roomManager }: AppContext): void {
  if (roomManager.isMovingAway(roomId)) {
    throw new RoomHandoverError(`Room ${roomId} is moving to another instance`);
  }
}

/** Call after every await that comes before a write for this socket. */
function assertNotAbandoned(op: RoomOp): void {
  if (op.abandoned) throw new Error("room:join abandoned");
}

/**
 * Resolve the local mediasoup cluster that will serve this join — origin (CAS
 * winner), cascade edge, or single-instance fallback. Extracted so the
 * snapshot-miss recovery (realtime-20) can re-run the FULL resolution after
 * detaching a stale edge. Throws `RoomHandoverError` if no cluster can be served.
 */
async function resolveClusterForJoin(
  roomId: string,
  context: AppContext,
): Promise<RoomMediaCluster> {
  const { roomManager, cascadeCoordinator, roomRegistry } = context;
  assertNotMovingAway(roomId, context);
  // selfId is INSTANCE_ID (identity, used for CAS ownership comparisons).
  const selfId = config.INSTANCE_ID;

  // Try to get/create the room locally first
  let cluster = roomManager.getRoom(roomId);

  // Ghost-cluster guard (same-region split-brain prevention). A pre-existing
  // local cluster is only legitimate if THIS instance owns the room via CAS
  // (origin) or is a registered cascade edge. A leftover cluster — e.g. an edge
  // whose origin closed but whose mediasoup cluster lingered in roomManager.rooms
  // — must NOT short-circuit the ownership/edge resolution below. Otherwise a
  // reconnect that the NLB routes to this instance is served on an orphaned
  // island: its room:userJoined / seat:updated broadcasts use .local + cascade
  // relay, and with no registered relay peer they reach NOBODY on the real
  // origin (the reconnecting user becomes invisible to everyone else while still
  // seeing them via the adapter-backed join snapshot). Drop the ghost and let the
  // CAS/edge path re-resolve ownership cleanly.
  if (cluster && roomRegistry) {
    const owner = await roomRegistry.getOwner(roomId);
    const ownedByMe = owner === selfId;
    const isRegisteredEdge = cascadeCoordinator?.isEdgeRoom(roomId) ?? false;
    if (!ownedByMe && !isRegisteredEdge) {
      logger.warn(
        { roomId, owner, selfId },
        "Evicting ghost room cluster (no valid ownership) before join",
      );
      await roomManager.evictLocalRoom(roomId);
      cluster = undefined;
    }
  }

  // Cross-Region Cascade Check (Laravel-discovered, between regions)
  if (!cluster && cascadeCoordinator) {
    const cascadeResult =
      await cascadeCoordinator.handleCrossRegionJoin(roomId);
    if (cascadeResult.isEdge) {
      cluster = await roomManager.getOrCreateRoom(roomId);
      logger.info(
        {
          roomId,
          originRegion: cascadeResult.originRegion,
          originIp: cascadeResult.originIp,
        },
        "Edge room created for cross-region cascade",
      );
    }
  }

  // Same-region ownership via Redis CAS.
  // Without this, two instances in the same region could both fall through to
  // getOrCreateRoom() and end up running independent mediasoup routers for the
  // same room — producers on instance A unreachable to listeners on instance B.
  //
  // The registry's `ip` field is PUBLIC_IP (reachability, used by edges to
  // construct the origin's base URL); selfId (INSTANCE_ID, defined above) is
  // identity for CAS comparisons. These were the same value historically; they
  // are intentionally distinct now.
  if (!cluster && roomRegistry) {
    assertNotMovingAway(roomId, context);
    const claim = await roomRegistry.claimOwnership(roomId, selfId);
    assertNotMovingAway(roomId, context);

    if (claim.won || claim.owner === selfId) {
      // We own the room (just claimed, or already owned but lost local cluster
      // after restart). Become origin.
      cluster = await roomManager.getOrCreateRoom(roomId);
      await roomRegistry.registerOrigin(roomId, {
        instanceId: selfId,
        ip: config.PUBLIC_IP,
        port: config.PORT,
        listenerCount: 0,
      });
      logger.info({ roomId, selfId }, "Origin claimed via Redis CAS");
      // assert the durable pin so Laravel's
      // fallback routing stops sending joiners to a non-owner sibling.
      if (claim.won && !roomManager.isMovingAway(roomId)) {
        context.laravelClient
          .assertRoomPin(roomId)
          .catch((err) =>
            reactError(err, { roomId }, "Failed to assert room pin"),
          );
      }
    } else if (cascadeCoordinator) {
      // Another instance in our region owns the room. Become an edge piping
      // from them. waitForOriginInfo handles the owner-init race.
      const edgeResult = await cascadeCoordinator.handleSameRegionEdge(
        roomId,
        claim.owner,
      );
      if (edgeResult.isEdge) {
        cluster = await roomManager.getOrCreateRoom(roomId);
        logger.info(
          { roomId, ownerInstanceId: claim.owner },
          "Edge room created for same-region cascade",
        );
      }
    }
  }

  // Fallback for single-instance / cascade-disabled deployments.
  // Also catches the path where roomRegistry was injected but cascade is off
  // and we lost CAS — there's no edge path available, so we surface the error
  // by leaving cluster null → we throw below.
  if (!cluster && !roomRegistry) {
    cluster = await roomManager.getOrCreateRoom(roomId);
  }

  if (!cluster) {
    throw new RoomHandoverError(
      `Cannot serve room ${roomId}: another instance owns it but cascade edge setup failed`,
    );
  }

  return cluster;
}

/**
 * Edge-only: fetch the origin's producers (piped), participants, and seat/music
 * snapshot in one round. `originUnreachable` flags a dead/relocated origin —
 * BOTH the participants and snapshot endpoints failing (AbortError on a dead
 * host, or 404 after the room moved). A single transient miss won't trip it.
 *
 * `seats[]` (from the snapshot) is always complete —
 * profiles come only from `participants[]`. If the snapshot succeeded but
 * participants failed alone, the origin is clearly reachable (so this is NOT
 * `originUnreachable` and the caller won't retry) — without a retry HERE that
 * lone failure would silently ship seats with mic-waves but no avatars. One
 * bounded retry before giving up; still null after the retry just means this
 * join's snapshot renders profile-less seats, same as any other transient miss.
 */
async function fetchEdgeOriginData(
  cascadeCoordinator: NonNullable<AppContext["cascadeCoordinator"]>,
  roomId: string,
  cluster: RoomMediaCluster,
  seatCount: number,
) {
  const [piped, firstParticipants, snapshot] = await Promise.all([
    cascadeCoordinator.fetchAndPipeExistingProducers(roomId, cluster),
    cascadeCoordinator.fetchOriginParticipants(roomId),
    cascadeCoordinator.fetchOriginRoomSnapshot(roomId, seatCount),
  ]);

  let originParticipants = firstParticipants;
  if (snapshot !== null && originParticipants === null) {
    originParticipants =
      await cascadeCoordinator.fetchOriginParticipants(roomId);
  }

  const originUnreachable = snapshot === null && originParticipants === null;
  return { piped, originParticipants, snapshot, originUnreachable };
}

// EXECUTE
async function processJoin(
  payload: JoinPayload,
  socket: Socket,
  context: AppContext,
  op: RoomOp,
) {
  const { roomId } = payload;
  const requestedSeatCount = payload.seatCount ?? config.DEFAULT_SEAT_COUNT;
  const {
    io,
    roomManager,
    clientManager,
    seatRepository,
    cascadeCoordinator,
    roomRegistry,
  } = context;

  // selfId is INSTANCE_ID (identity, used for CAS ownership comparisons).
  const selfId = config.INSTANCE_ID;

  let cluster = await resolveClusterForJoin(roomId, context);
  // A Livestream join must cost the same at any Room size: no fleet-wide
  // participant list, no walk over local clients, no per-join broadcast.
  const isLivestream = cluster.kind === "livestream";

  // seat-count authority. The joiner's payload seatCount
  // is applied ONLY when it establishes the room (state fresh from creation,
  // source "default"). After that the sole writer is the Laravel room.updated
  // relay — a stale client's join can no longer shrink the room's seat layout.
  // Resolved BEFORE any seat reads below so the whole join (edge snapshot,
  // getSeats, response) uses the authoritative count, and BEFORE
  // adjustParticipantCount so the get→save here can't lose its update.
  const { seatCount, isPrivate } = await resolveJoinState(
    roomId,
    requestedSeatCount,
    context,
  );

  // Refresh ownership TTL on every join so long-running celebrity broadcasts
  // don't hit the 24h orphan window. No-op (via Lua check) if we're not the owner.
  if (roomRegistry) {
    roomRegistry
      .refreshOwnership(roomId, selfId)
      .catch((err) =>
        reactError(err, { roomId }, "Failed to refresh room ownership TTL"),
      );
  }

  // NOTE: rtpCapabilities is captured AFTER the edge snapshot block — the
  // realtime-20 recovery may swap `cluster` (detach stale edge → re-resolve as
  // origin), and the response must carry the FINAL cluster's router caps.

  // if this socket is still a member of a DIFFERENT room (room switch
  // without an explicit room:leave), tear that prior room down first —
  // otherwise the user stays a ghost member: still in the old Socket.IO room,
  // still holding its seat, its participant count never decremented.
  assertNotAbandoned(op);
  const userId = socket.data.user.id;
  // Before the prior Room is left: a refused user stays where they are.
  // Where the HLS tier places the Viewers nobody is refused: admitViewer does that below.
  if (isLivestream && (isPrivate || !tierPlacesViewers(roomId, context))) {
    const cap = isPrivate
      ? config.LIVESTREAM_PRIVATE_VIEWER_CAP
      : config.LIVESTREAM_WEBRTC_VIEWER_LIMIT;
    assertRoomHasPlace(roomId, userId, cap, context);
  }
  const priorRoomId = clientManager.getClient(socket.id)?.roomId;
  if (priorRoomId && priorRoomId !== roomId) {
    logger.info(
      { socketId: socket.id, userId, priorRoomId, roomId },
      "Room switch detected — leaving prior room before join",
    );
    await performRoomLeave(socket, context, priorRoomId);
    assertNotAbandoned(op);
  }

  // No await from here to setClientRoom: the move closes the sockets it finds in the Room.
  assertNotMovingAway(roomId, context);
  setEnteredBy(socket, op);
  clientManager.setClientRoom(socket.id, roomId);

  // re-claim a seat RESERVED through the reconnect grace
  // window. If this user's slot still carries a live disconnectedAt marker (set
  // by finalizeLeave on a genuine disconnect), clear it now — the seat then
  // reappears as occupied in this joiner's own snapshot (built below, after the
  // marker clears), and afterJoin broadcasts a seat:updated so everyone else
  // re-fills the seat they saw cleared at disconnect time. A slot swept or
  // reassigned during the outage no longer matches this user, so reclaim yields
  // and they join as a listener. Runs BEFORE the edge snapshot fetch so the
  // origin's HTTP snapshot (same-region shared Redis) already reflects the
  // cleared marker; a no-op for cross-region edges whose seats live in the
  // origin's Redis (those users are never reserved — see finalizeLeave).
  const reclaim = await seatRepository.reclaimSeat(
    roomId,
    String(userId),
    Date.now(),
    config.SEAT_RETENTION_GRACE_MS,
  );
  if (reclaim.reclaimed) {
    logger.info(
      { roomId, userId, seatIndex: reclaim.seatIndex },
      "Seat re-claimed on rejoin within grace window",
    );
  }
  // room:userJoined is broadcast normally on reclaim (below): every client saw
  // the disconnect as a real leave, so the rejoin is a real (re)join — the
  // roster entry returns via userJoined and the seat via afterJoin's
  // seat:updated. No client population needs special-casing anymore.

  // Use fetchSockets() to discover participants across ALL instances
  // sharing the same Redis adapter, not just the local process.
  // via fetchSocketsSafe so a ghost adapter subscriber degrades the
  // snapshot to local-only instead of throwing and failing the entire join.
  const remoteSockets = isLivestream
    ? []
    : await fetchSocketsSafe(io, roomId, logger);
  const participants: {
    id: number;
    name: string;
    signature: string;
    avatar: string;
    frame_id: number | null;
    chat_bubble_id: number | null;
    entry_animation_id: number | null;
    data_card_id: number | null;
    mice_wave_id: number | null;
    slides_id: number | null;
    gender: number;
    country: string;
    wealth_xp: string;
    charm_xp: string;
    vip_level: number;
    date_of_birth: string | null;
    isSpeaker: boolean;
    /** optional — cross-region origins on an older release omit it. */
    room_role?: RoomRole | null | undefined;
    equipped_badges?: {
      slot_position: number;
      badge_id: number;
      image_url: string | null;
    }[];
  }[] = [];
  const existingProducers: {
    producerId: string;
    userId: number;
    source: string;
  }[] = [];

  // Deduplicate by userId (same user may have stale sockets across instances)
  const seenUserIds = new Set<number>();

  for (const rs of remoteSockets) {
    const remoteUser = rs.data?.user;
    if (!remoteUser || rs.id === socket.id) continue;
    if (seenUserIds.has(remoteUser.id)) continue;
    seenUserIds.add(remoteUser.id);

    participants.push({
      id: remoteUser.id,
      name: remoteUser.name,
      signature: remoteUser.signature,
      avatar: remoteUser.avatar,
      frame_id: remoteUser.frame_id,
      chat_bubble_id: remoteUser.chat_bubble_id,
      entry_animation_id: remoteUser.entry_animation_id,
      data_card_id: remoteUser.data_card_id,
      mice_wave_id: remoteUser.mice_wave_id,
      slides_id: remoteUser.slides_id,
      gender: remoteUser.gender,
      country: remoteUser.country,
      wealth_xp: remoteUser.wealth_xp,
      charm_xp: remoteUser.charm_xp,
      vip_level: remoteUser.vip_level ?? 0,
      date_of_birth: remoteUser.date_of_birth ?? null,
      isSpeaker: false, // Will be updated below from local clientManager
      room_role: roomRoleFor(rs.data, roomId),
      equipped_badges: remoteUser.equipped_badges,
    });
  }

  // Producer tracking remains local — mediasoup producers only exist on the local instance
  // Build Map for O(1) participant lookup (was O(n²) with .find() in loop)
  const participantMap = new Map(participants.map((p) => [p.id, p]));
  const allLocalClients = isLivestream
    ? []
    : clientManager.getClientsInRoom(roomId);
  for (const c of allLocalClients) {
    if (c.socketId === socket.id) continue;

    // Only verify local sockets (remote ones are validated by fetchSockets)
    const clientSocket = io.sockets.sockets.get(c.socketId);
    if (!clientSocket?.connected) {
      logger.warn(
        { socketId: c.socketId, userId: c.userId, roomId },
        "Removing stale local client",
      );
      clientManager.removeClient(c.socketId);
      continue;
    }

    const participant = participantMap.get(c.userId);
    if (participant) {
      participant.isSpeaker = c.isSpeaker;
    }

    // hand new joiners ALL of this client's producers (mic
    // AND music), each tagged with its `source` — not one per kind.
    for (const [source, producerId] of c.producers) {
      existingProducers.push({ producerId, userId: c.userId, source });
    }
  }

  // edges have no local speakers — the producers actually live
  // on the origin. Fetch the origin's producer list and pipe each one so the
  // joining listener can consume against EDGE-LOCAL producer IDs. Replace
  // (don't merge) because the loop above only sees edge-local clients, none
  // of whom can be speakers without bidirectional piping.
  //
  // also fetch the origin's participants so the edge user's
  // join response shows the full room, not just same-region sockets. Without
  // this, cross-region rooms appear empty until other-region users move
  // (relay-driven room:userJoined).
  //
  // snapshot of origin's seat + music state for the same
  // reason — Redis is per-region.
  let originSnapshot: Awaited<
    ReturnType<
      NonNullable<typeof cascadeCoordinator>["fetchOriginRoomSnapshot"]
    >
  > | null = null;
  if (cascadeCoordinator?.isEdgeRoom(roomId)) {
    let edge: Awaited<ReturnType<typeof fetchEdgeOriginData>> | null =
      await fetchEdgeOriginData(cascadeCoordinator, roomId, cluster, seatCount);

    // realtime-20: a cached edge whose origin is unreachable (host hard-killed
    // before drain → never relayed room:closed, so this edge was never torn
    // down; or origin relocated) must NOT serve a broken degraded join. The
    // ghost-guard above can't catch it (isEdgeRoom is true) and the snapshot
    // fetches just blackhole on the dead IP. Detach the stale edge and re-run
    // the FULL resolution once: the dead origin's CAS key has expired (≤90s) so
    // this instance claims origin locally and heals, or re-attaches to the
    // origin's live new host. Bounded to a single retry — never loops.
    if (edge.originUnreachable) {
      logger.warn(
        { roomId, selfId },
        "Edge origin unreachable on join — detaching stale edge and re-resolving",
      );
      await cascadeCoordinator.handleOriginClosed(roomId);
      cluster = await resolveClusterForJoin(roomId, context);

      if (cascadeCoordinator.isEdgeRoom(roomId)) {
        // Re-resolved to a (live) origin elsewhere — fetch once more. If it
        // still fails we degrade to empty/local below rather than retry again.
        edge = await fetchEdgeOriginData(
          cascadeCoordinator,
          roomId,
          cluster,
          seatCount,
        );
      } else {
        // Became origin locally (CAS claim) — no edge snapshot to apply; local
        // participants/seats (built above + below) are now authoritative.
        edge = null;
      }
    }

    if (edge) {
      originSnapshot = edge.snapshot;

      // edges have no local speakers — replace existingProducers
      // with the producers we just piped from the origin.
      existingProducers.length = 0;
      existingProducers.push(...edge.piped);

      // Merge origin's participants in, deduping by userId. Origin is the
      // authoritative source for cross-region users — local participants[]
      // here only carries same-region sockets that fetchSockets() saw.
      if (edge.originParticipants) {
        for (const op of edge.originParticipants) {
          if (op.id === userId) continue; // never add the joining user
          if (participantMap.has(op.id)) continue;
          participants.push(op);
          participantMap.set(op.id, op);
        }
      }

      // Mark participants whose producers we just piped as speakers so the UI
      // shows the right state for pre-existing speakers on edge join.
      for (const p of edge.piped) {
        const participant = participantMap.get(p.userId);
        if (participant) participant.isSpeaker = true;
      }
    }
  }

  // reverse-piped producers (speakers connected through
  // another instance) are registered on this origin's source router but have
  // no local clientManager entry, so the local-client loop above never sees
  // them — an origin-side joiner would miss every cross-instance speaker.
  // The router-level list is authoritative (it is exactly what
  // /internal/room/:id/producers serves to attaching edges); merge anything
  // the local loop didn't surface. Edge joins are excluded: their list was
  // just replaced wholesale with the origin's piped producers above.
  if (!cascadeCoordinator?.isEdgeRoom(roomId)) {
    const knownProducerIds = new Set(
      existingProducers.map((p) => p.producerId),
    );
    for (const sp of cluster.getSourceProducers()) {
      if (knownProducerIds.has(sp.producerId)) continue;
      if (sp.userId === userId) continue; // never hand a joiner their own stale producer
      existingProducers.push({
        producerId: sp.producerId,
        userId: sp.userId,
        source: sp.source,
      });
      const participant = participantMap.get(sp.userId);
      if (participant) participant.isSpeaker = true;
    }
  }

  // Captured here (not earlier): the realtime-20 recovery may have swapped
  // `cluster`, so the response must reflect the FINAL cluster's router caps.
  const rtpCapabilities = cluster.router?.rtpCapabilities;

  // Get seat data — origin's snapshot wins for edges (origin's Redis is
  // authoritative; local Redis only holds same-region writes).
  let seats: { seatIndex: number; userId: number; isMuted: boolean }[];
  let lockedSeats: number[];
  if (originSnapshot) {
    seats = originSnapshot.seats;
    lockedSeats = originSnapshot.lockedSeats;
  } else {
    const roomSeatsData = await seatRepository.getSeats(roomId, seatCount);
    lockedSeats = roomSeatsData.filter((s) => s.locked).map((s) => s.index);
    seats = [];
    for (const seatData of roomSeatsData) {
      // Reserved (grace-held) seats render EMPTY: the occupant's leave was
      // already broadcast, so listing them here would recreate the ghost-seat
      // roster/seat skew. Their slot is still protected by seat:take.
      if (seatData.userId && !seatData.reserved) {
        seats.push({
          seatIndex: seatData.index,
          userId: Number(seatData.userId),
          isMuted: seatData.muted,
        });
      }
    }
  }

  assertNotAbandoned(op);
  if (isLivestream) admitViewer(roomId, socket.id, userId, isPrivate, context);
  socket.join(roomId);

  // Parallel Redis operations (safe — these use different Redis keys)
  const [newCount, , , localMusicPlayer] = await Promise.all([
    roomManager.state.adjustParticipantCount(roomId, 1),
    context.autoCloseService.recordActivity(roomId),
    context.userRoomRepository.setUserRoom(userId, roomId),
    getMusicPlayerState(context.redis, roomId),
  ]);

  // Origin's musicPlayer state wins for edges (per-region Redis again).
  const musicPlayer = originSnapshot
    ? originSnapshot.musicPlayer
    : localMusicPlayer;

  // Late-joiner replay: any app-scope slide still inside its window plays for
  // this joiner too (app slides show in *every* live room). Failure is
  // non-fatal — a missed slide must never block the join.
  const activeAppSlides = await new ActiveAppSlidesRepository(context.redis)
    .getActive()
    .catch(() => [] as unknown[]);

  // live-round snapshot for late joiners / reconnects. Read
  // from Redis so every instance of a cascaded room agrees. Skipped (no read)
  // while the game is off; never throws.
  const luckyNumber = config.LUCKY_NUMBER_ENABLED
    ? await readLuckyNumberSnapshot(context.redis, roomId)
    : null;

  // Room Video Snapshot for late joiners. Origin's wins for
  // edges (an origin on the previous release omits the field → null). No Redis
  // read at all while the flag is off.
  const videoPlayer = !config.VIDEO_PLAYER_ENABLED
    ? null
    : originSnapshot
      ? (originSnapshot.videoPlayer ?? null)
      : await getVideoPlayerState(context.redis, roomId);

  const livestream = isLivestream
    ? livestreamJoinView(
        cluster,
        roomManager.livestreamHostOf(roomId),
        seats,
        newCount,
        roomManager.livestreamHostAway.statusOf(roomId),
      )
    : null;

  return {
    rtpCapabilities,
    livestream,
    participants,
    seats,
    lockedSeats,
    existingProducers,
    musicPlayer,
    activeAppSlides,
    luckyNumber,
    videoPlayer,
    newCount,
    userId,
    reclaimedSeat: reclaim.reclaimed
      ? {
          seatIndex: reclaim.seatIndex ?? -1,
          isMuted: reclaim.isMuted ?? false,
        }
      : null,
  };
}

/**
 * resolve the seat count this join must use, and whether the Room is private.
 *
 * Rules:
 *  - No room state (degraded/racing create): the payload is the only signal.
 *  - Source "default" (state fresh from doCreateRoom, no join has established
 *    it yet): this IS the room-establishing join — apply the payload count and
 *    lock it as "client".
 *  - Anything else ("client", "laravel", or a legacy key without the field):
 *    room state is authoritative; a mismatching payload is logged for
 *    stale-client observability and NEVER applied.
 */
async function resolveJoinState(
  roomId: string,
  requestedSeatCount: number,
  context: AppContext,
): Promise<{ seatCount: number; isPrivate: boolean }> {
  const state = await context.roomManager.state.get(roomId);
  if (!state) return { seatCount: requestedSeatCount, isPrivate: false };
  const isPrivate = state.isPrivate === true;

  if (state.seatCountSource === "default") {
    state.seatCount = requestedSeatCount;
    state.seatCountSource = "client";
    await context.roomManager.state.save(state);
    return { seatCount: requestedSeatCount, isPrivate };
  }

  if (state.seatCount !== requestedSeatCount) {
    logger.warn(
      {
        roomId,
        requestedSeatCount,
        authoritativeSeatCount: state.seatCount,
        seatCountSource: state.seatCountSource ?? "legacy",
      },
      "Joiner seatCount mismatch ignored — room state is authoritative",
    );
  }
  return { seatCount: state.seatCount, isPrivate };
}

// REACT
function afterJoin(
  result: Awaited<ReturnType<typeof processJoin>>,
  payload: JoinPayload,
  socket: Socket,
  context: AppContext,
) {
  const { roomId } = payload;

  // coalesce the join churn — buffer the latest status; at most one
  // update per Room per window reaches Laravel (was a direct fire-and-forget POST
  // on every join, which flooded the shared internal rate limiter under load).
  if (result.newCount !== null) {
    context.statusCoalescer.submit(roomId, {
      is_live: true,
      participant_count: result.newCount,
      hosting_region: config.AWS_REGION,
      hosting_ip: config.PUBLIC_IP || config.MEDIASOUP_ANNOUNCED_IP || null,
      hosting_port: config.PORT,
    });
  }

  // warm the joiner's ledger key when cold so
  // the first tap is not judged `cold`. Fire-and-forget; no-op when off.
  void ensureWarm(socket.data.user.id);

  void leaveOtherRooms(socket, roomId, context).catch((err) =>
    reactError(err, { roomId, userId: result.userId }, "Leaving the user's other Rooms failed"),
  );

  const u = socket.data.user;
  // A Livestream Viewer gets no roster (the count arrives on a timer), and the
  // role lookup would cost one Laravel call per Viewer for a badge no one sees.
  if (!result.livestream) {
    // resolve the joiner's rank in the background — the join
    // never waits on Laravel; the badge arrives via room:userRole.
    resolveJoinerRoomRole(socket, roomId, context);

    emitToRoom(
      socket,
      roomId,
      "room:userJoined",
      {
        userId: u.id,
        user: {
          id: u.id,
          name: u.name,
          signature: u.signature,
          avatar: u.avatar,
          frame_id: u.frame_id,
          chat_bubble_id: u.chat_bubble_id,
          entry_animation_id: u.entry_animation_id,
          data_card_id: u.data_card_id,
          mice_wave_id: u.mice_wave_id,
          slides_id: u.slides_id,
          gender: u.gender,
          country: u.country,
          wealth_xp: u.wealth_xp,
          charm_xp: u.charm_xp,
          vip_level: u.vip_level ?? 0,
          date_of_birth: u.date_of_birth ?? null,
          equipped_badges: u.equipped_badges ?? [],
        },
      },
      context.cascadeRelay,
    );
  } else {
    // No roster, so the entry animation travels on its own capped event.
    announceLivestreamEntry(socket, roomId, result.livestream.host.userId, context);
  }

  // Reclaim re-sync: every client rendered the disconnect as a real leave
  // (seat cleared), so on a successful within-grace reclaim the seat must be
  // explicitly re-filled for the whole room — room:userJoined alone only
  // restores the roster entry.
  if (result.reclaimedSeat && result.reclaimedSeat.seatIndex >= 0) {
    emitToRoom(
      socket,
      roomId,
      "seat:updated",
      {
        seatIndex: result.reclaimedSeat.seatIndex,
        userId: u.id,
        isMuted: result.reclaimedSeat.isMuted,
      },
      context.cascadeRelay,
    );
  }

  logger.info(
    {
      roomId,
      userId: result.userId,
      participantCount: result.participants.length,
      seatCount: result.seats.length,
      lockedSeatsCount: result.lockedSeats.length,
      producerCount: result.existingProducers.length,
    },
    "Sending initial room state",
  );
}

export const joinRoomHandler = createHandler(
  "room:join",
  joinRoomSchema,
  (payload, socket, context): Promise<HandlerResult> =>
    runRoomOp(socket, (op) => joinRoom(payload, socket, context, op)),
);

async function joinRoom(
  payload: JoinPayload,
  socket: Socket,
  context: AppContext,
  op: RoomOp,
): Promise<HandlerResult> {
  // GATE
  const userId = socket.data.user.id;
  const blockStatus = await getJoinBlockStatus(
    payload.roomId,
    userId,
    context,
  );
  if (blockStatus.blocked) {
    logger.info(
      { roomId: payload.roomId, userId, ...blockStatus },
      "room:join rejected — user blocked (Redis mirror)",
    );
    return {
      success: false,
      error: Errors.ROOM_BLOCKED,
      permanent: blockStatus.permanent,
      remaining_seconds: blockStatus.remainingSeconds,
    } as HandlerResult;
  }

  if (op.abandoned) return abandonJoin(payload.roomId, socket, context, op);

  // EXECUTE
  let result: Awaited<ReturnType<typeof processJoin>>;
  try {
    result = await runNewestJoin(socket, payload.roomId, op, () =>
      processJoin(payload, socket, context, op),
    );
  } catch (err) {
    if (op.abandoned) return abandonJoin(payload.roomId, socket, context, op, err);
    // transient owner hand-over — not an internal error.
    // A machine-readable code lets the client retry once; the owner's next
    // heartbeat asserts the pin so the retry lands on the right instance.
    if (err instanceof RoomHandoverError) {
      logger.warn(
        { roomId: payload.roomId, userId, err: err.message },
        "room:join deferred — room owner hand-over in progress",
      );
      return { success: false, error: Errors.ROOM_HANDOVER } as HandlerResult;
    }
    if (err instanceof RoomFullError) {
      logger.info(
        { roomId: payload.roomId, userId, cap: err.cap },
        "room:join rejected — Livestream Room is full",
      );
      return { success: false, error: Errors.ROOM_FULL, cap: err.cap } as HandlerResult;
    }
    throw err;
  }
  // It got in just before it was abandoned, and is about to be taken out again:
  // announcing it now would leave a ghost on everyone's roster.
  if (op.abandoned) return abandonJoin(payload.roomId, socket, context, op);

  // REACT
  afterJoin(result, payload, socket, context);

  // Read last: an event sent while the join was still running must not be undone by an older ack.
  const livestream: LivestreamJoinView | null = result.livestream && {
    ...result.livestream,
    playback: context.livestreamHls.playbackOf(payload.roomId, socket.id),
  };

  // Return flat — frontend reads response.rtpCapabilities directly
  return {
    success: true,
    rtpCapabilities: result.rtpCapabilities,
    participants: result.participants,
    seats: result.seats,
    lockedSeats: result.lockedSeats,
    existingProducers: result.existingProducers,
    musicPlayer: result.musicPlayer,
    activeAppSlides: result.activeAppSlides,
    // FE hides the start button when the game is off.
    luckyNumberEnabled: config.LUCKY_NUMBER_ENABLED,
    // null unless a round is live right now.
    luckyNumber: result.luckyNumber,
    // FE hides every video entry point when false.
    videoPlayerEnabled: config.VIDEO_PLAYER_ENABLED,
    // null unless a Room Video is live right now.
    videoPlayer: result.videoPlayer,
    // this server's clock (epoch ms) at reply time — the
    // late joiner's first clock-offset sample. The Snapshot's own `serverTs` is
    // the last write (up to a heartbeat old while playing, arbitrary when
    // paused), so it cannot anchor the offset; without this a phone whose clock
    // is off would land on the wrong second. Flag-gated like the rest.
    ...(config.VIDEO_PLAYER_ENABLED && { serverNow: Date.now() }),
    // Livestream Rooms only: kind, viewerCount, host, hostLive, hostAway, playback. An Audio Room's ack gains no key.
    ...livestream,
  } as HandlerResult;
}

function abandonJoin(
  roomId: string,
  socket: Socket,
  context: AppContext,
  op: RoomOp,
  err?: unknown,
): HandlerResult {
  const userId: number = socket.data.user.id;
  logger.info({ roomId, userId, socketId: socket.id, err }, "room:join abandoned");
  void undoAbandonedJoin(socket, roomId, op, context).catch((undoErr) =>
    reactError(undoErr, { roomId, userId }, "Undoing an abandoned join failed"),
  );
  return { success: false, error: Errors.NOT_IN_ROOM };
}
