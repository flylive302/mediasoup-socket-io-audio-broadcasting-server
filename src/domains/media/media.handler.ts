import type * as mediasoup from "mediasoup";
import type { AppContext } from "@src/context.js";
import { logger } from "@src/infrastructure/logger.js";
import {
  transportCreateSchema,
  transportConnectSchema,
  audioProduceSchema,
  audioConsumeSchema,
  consumerResumeSchema,
  selfMuteSchema,
  transportRestartIceSchema,
} from "@src/socket/schemas.js";
import { createHandler } from "@src/shared/handler.utils.js";
import { emitToRoom, broadcastToRoom } from "@src/shared/room-emit.js";
import { retryAsync } from "@src/shared/retry.js";
import { isOnHlsTier } from "@src/domains/livestream-video/livestream-video.gates.js";
import { Errors } from "@src/shared/errors.js";
import { metrics } from "@src/infrastructure/metrics.js";
import { seenRecently } from "@src/infrastructure/sentry/dedupe.js";
import { getIceServers } from "@src/config/iceServers.js";
import { reactError } from "@src/shared/react-error.js";
import { isClosedTransportError } from "@src/shared/closed-transport-error.js";
import { refuseLivestreamAudioProduce } from "@src/domains/livestream-video/livestream-host.gate.js";
import { refuseMicWithoutSeat } from "@src/domains/media/mic-seat.gate.js";
import { refuseMusicWithoutRank } from "@src/domains/media/music-rank.gate.js";
import { announceProducersClosed } from "@src/domains/media/close-user-mic.js";
import { findOwnedConsumer } from "@src/domains/media/consumer-ownership.js";
import type { Socket } from "socket.io";
import type { ClientData } from "@src/client/clientManager.js";

/**
 * GATE (platform-security 01) — media operations are only valid for a socket
 * that has actually joined the room.
 *
 * Without this, any authenticated account could run `transport:create →
 * transport:connect → audio:produce` against an arbitrary `roomId` lifted from
 * the payload: the producer is registered on that room's cluster and
 * `audio:newProducer` is broadcast to it, so listeners hear a speaker who is
 * not in their participant list and whom no moderator can identify or remove.
 * `transport:restartIce` below has always carried this check — the same
 * `socket.rooms` predicate used by the chat, gift and seat-reaction domains.
 * These three handlers simply never got it. Same predicate, same EXISTING
 * `NOT_IN_ROOM` error, so clients need no new handling.
 *
 * Returns true when the caller may proceed. A rejection is counted on every
 * occurrence — the expected steady state is zero, so the rate itself is the
 * alarm — but the identifying warn is deduped per socket per minute. The
 * rejection path is client-driven and unbounded (the same reason
 * `handler.utils.ts` dedupes its GATE captures), and an epic about flood
 * ceilings must not ship a floodable log write.
 */
function isRoomMember(socket: Socket, roomId: string, event: string): boolean {
  if (socket.rooms.has(roomId)) return true;

  metrics.mediaRoomGateRejections.inc({ event });
  if (!seenRecently(`not-in-room|${socket.id}`)) {
    logger.warn(
      { event, roomId, userId: socket.data.user?.id, socketId: socket.id },
      "Media operation rejected — socket has not joined this room",
    );
  }
  return false;
}

// 1. Create Transport
const transportCreateHandler = createHandler(
  "transport:create",
  transportCreateSchema,
  async (payload, socket, context) => {
    const { type, roomId } = payload;

    if (!isRoomMember(socket, roomId, "transport:create")) {
      return { success: false, error: Errors.NOT_IN_ROOM };
    }

    // Limit transports per client (1 producer + 1 consumer max)
    const client = context.clientManager.getClient(socket.id);
    if (client && client.transports.size >= 2) {
      return { success: false, error: Errors.TRANSPORT_LIMIT };
    }

    const cluster = context.roomManager.getRoom(roomId);
    if (!cluster) {
      return { success: false, error: Errors.ROOM_NOT_FOUND };
    }

    const transport = await cluster.createWebRtcTransport(type === "producer");

    // Track transport on client for cleanup
    if (client) {
      client.transports.set(transport.id, type);
    }

    return {
      success: true,
      data: {
        id: transport.id,
        iceParameters: transport.iceParameters,
        iceCandidates: transport.iceCandidates,
        dtlsParameters: transport.dtlsParameters,
        iceServers: await getIceServers(),
      },
    };
  },
);

// 2. Connect Transport
const transportConnectHandler = createHandler(
  "transport:connect",
  transportConnectSchema,
  async (payload, socket, context) => {
    const { roomId, transportId, dtlsParameters } = payload;

    if (!isRoomMember(socket, roomId, "transport:connect")) {
      return { success: false, error: Errors.NOT_IN_ROOM };
    }

    const cluster = context.roomManager.getRoom(roomId);
    const transport = cluster?.getTransport(transportId);

    if (!transport || transport.closed) {
      return { success: false, error: Errors.TRANSPORT_NOT_FOUND };
    }

    // same benign race as
    // restartIce — teardown between GATE and the worker call.
    try {
      await transport.connect({
        dtlsParameters: dtlsParameters as mediasoup.types.DtlsParameters,
      });
      return { success: true };
    } catch (err) {
      if (isClosedTransportError(err)) {
        logger.info(
          { roomId, transportId },
          "transport:connect raced a closed transport — benign",
        );
        return { success: false, error: Errors.TRANSPORT_NOT_FOUND };
      }
      throw err;
    }
  },
);

// 2b. Restart ICE — client transport recovery.
// GATE: transport must exist and belong to the caller's room; EXECUTE:
// mediasoup regenerates ICE ufrag/pwd, client applies them via
// transport.restartIce() and re-gathers candidates. No producer/consumer state
// is touched, so a successful restart resumes media on the existing pipeline.
const transportRestartIceHandler = createHandler(
  "transport:restartIce",
  transportRestartIceSchema,
  async (payload, socket, context) => {
    const { roomId, transportId } = payload;

    // Deliberately NOT routed through isRoomMember: restartIce races teardown
    // by design (see below), so a benign disconnect-in-flight rejection here
    // would pollute the abuse counter the three media gates feed.
    if (!socket.rooms.has(roomId)) {
      return { success: false, error: Errors.NOT_IN_ROOM };
    }

    const cluster = context.roomManager.getRoom(roomId);
    const transport = cluster?.getTransport(transportId);
    if (!transport || transport.closed) {
      return { success: false, error: Errors.TRANSPORT_NOT_FOUND };
    }

    // the transport can close between the GATE check and this
    // call (disconnect teardown / room close), making the mediasoup worker
    // reject with InvalidStateError or "Channel request handler ... not
    // found". That race is benign — tell the client the transport is gone
    // (typed error → full rebuild) instead of throwing a 500 into Sentry.
    try {
      const iceParameters = await transport.restartIce();
      return { success: true, data: { iceParameters } };
    } catch (err) {
      if (isClosedTransportError(err)) {
        logger.info(
          { roomId, transportId },
          "restartIce raced a closed transport — benign",
        );
        return { success: false, error: Errors.TRANSPORT_NOT_FOUND };
      }
      throw err;
    }
  },
);

// 3. Produce (Audio) — always on source router
const audioProduceHandler = createHandler(
  "audio:produce",
  audioProduceSchema,
  async (payload, socket, context) => {
    const { roomId, transportId, kind, rtpParameters } = payload;

    if (!isRoomMember(socket, roomId, "audio:produce")) {
      return { success: false, error: Errors.NOT_IN_ROOM };
    }

    // dj-talk-over/01 compat: TS infers the schema's Input shape here (Zod's
    // `.default()` widens Input to optional) even though `.default()`
    // guarantees the parsed value is always populated at runtime — fall back
    // explicitly so this stays type-safe without relying on that inference.
    const source = payload.source ?? "mic";
    const cluster = context.roomManager.getRoom(roomId);
    const transport = cluster?.getTransport(transportId);

    if (!transport) {
      return { success: false, error: Errors.TRANSPORT_NOT_FOUND };
    }

    const notHost = await refuseLivestreamAudioProduce(
      roomId,
      String(socket.data.user.id),
      context,
    );
    if (notHost) return notHost;

    const notSeated = await refuseMicWithoutSeat(roomId, source, socket, context);
    if (notSeated) return notSeated;

    const notManager = await refuseMusicWithoutRank(roomId, source, socket, context);
    if (notManager) return notManager;

    // The gates awaited: the transport can close meanwhile.
    if (transport.closed) {
      return { success: false, error: Errors.TRANSPORT_NOT_FOUND };
    }

    const producer = await transport.produce({
      kind,
      rtpParameters: rtpParameters as mediasoup.types.RtpParameters,
      appData: { userId: socket.data.user.id, source },
    });
    // Before the old mic closes below: a Host who swaps mics would look gone.
    cluster?.trackProducer(producer);

    // Track producer on client, keyed by `source` (not `kind`) so mic + music
    // coexist for discovery by new joiners.
    const client = context.clientManager.getClient(socket.id);
    if (client) {
      // this map entry used to be overwritten
      // outright. The displaced producer stayed live and cluster-registered —
      // still piped to the distribution routers, still consumable — so one user
      // ended up with TWO audible producers and was heard doubled by the whole
      // room, unreachable by any client-side cleanup.
      closeDisplacedProducer(client, source, producer.id, socket, roomId, context);

      client.producers.set(source, producer.id);
      client.isSpeaker = true;
      logger.debug(
        { userId: client.userId, producerId: producer.id, kind, source },
        "Producer tracked on client",
      );
    }

    // Add to the audio-level observer — mic only: DJ music must not light up
    // the speaking indicator.
    if (source === "mic" && cluster?.audioObserver) {
      await cluster.audioObserver.addProducer({ producerId: producer.id });
    }

    // Register producer in cluster — auto-pipes to distribution routers
    // MUST complete before notifying listeners so piped producers exist.
    // All-or-nothing: registerProducer throws when piping fails post-retry;
    // close the producer and fail the ack so the client re-produces, instead
    // of leaving a half-piped speaker some listeners can't hear.
    if (cluster) {
      try {
        // The ClientLeg opts this producer into audio-quality sampling
        // (observability-audio-quality 01). Only real participant legs pass
        // one; relay pipe producers deliberately do not. roomId/userId are
        // used for ticket 03's log path and are NEVER metric labels.
        await cluster.registerProducer(producer, {
          roomId,
          userId: String(socket.data.user.id),
        });
      } catch (err) {
        logger.error(
          { err, roomId, producerId: producer.id },
          "audio:produce failed — could not pipe producer to distribution routers",
        );
        producer.close();
        untrackProducer(client, source, producer.id);
        return { success: false, error: Errors.INTERNAL_ERROR };
      }
    }

    // The Seat can be lost, or a newer mic opened, while the worker was busy.
    // ⛔ No await between this read and the announce, or the gap is open again.
    const seatLost = await refuseMicWithoutSeat(roomId, source, socket, context);
    const superseded = client !== undefined && client.producers.get(source) !== producer.id;
    if (seatLost || superseded || producer.closed) {
      abandonProducer(producer, client, source, socket, roomId, context);
      return seatLost ?? { success: false, error: Errors.PRODUCER_NOT_FOUND };
    }

    // a new speaker changes the broadcast mix topology. No-op unless
    // this Room is publishing HLS; otherwise re-syncs the mixer + restarts FFmpeg.
    context.broadcastController.onSpeakerChange(roomId);

    const userId = socket.data.user.id;
    const newProducerEvent = { producerId: producer.id, userId, kind: "audio", source };

    // Reverse-pipe handling: if this socket is on an EDGE for this room, the
    // speaker's audio lives on this edge but origin & other edges hear silence
    // until we open a reverse pipe. setupReversePipe drives the handshake;
    // origin then broadcasts its own audio:newProducer (with originatingEdgeId
    // tagged) to all edges, so we must NOT also relay this edge-local event
    // cross-instance — that would race with origin's broadcast and try to
    // re-pipe our own audio back to ourselves.
    const isEdgeRoom =
      context.cascadeCoordinator?.isEdgeRoom(roomId) ?? false;

    if (isEdgeRoom && context.cascadeCoordinator && cluster) {
      // Local broadcast first so this edge's listeners don't wait on the
      // reverse-pipe handshake to start consuming the local producer.
      socket.local.to(roomId).emit("audio:newProducer", newProducerEvent);

      // Open the reverse pipe in the background, retrying with backoff —
      // a one-shot failure used to leave this speaker permanently silent to
      // every other instance. Still fire-and-forget
      // so local listeners never wait on the cross-instance handshake.
      const coordinator = context.cascadeCoordinator;
      void retryAsync(
        () => coordinator.setupReversePipe(roomId, producer, cluster, userId),
        { attempts: 3, baseDelayMs: 500, accept: (r) => Boolean(r) },
      )
        .then((result) => {
          if (!result) {
            reactError(
              new Error("reverse pipe setup exhausted retries"),
              { roomId, edgeProducerId: producer.id, userId, attempts: 3, trigger: "produce" },
              "Reverse pipe setup failed after retries — cross-instance listeners will be silent for this speaker",
              { level: "warn" },
            );
          }
        })
        .catch((err) => {
          reactError(err, { roomId, edgeProducerId: producer.id, userId }, "Reverse pipe setup threw after retries", { level: "error" });
        });
    } else {
      // Origin path (or single-instance/cascade-off): emitToRoom is the
      // cascade-aware combined local + relay broadcast.
      emitToRoom(
        socket,
        roomId,
        "audio:newProducer",
        newProducerEvent,
        context.cascadeRelay,
      );
    }

    reactOnProducerClose(producer, client, source, isEdgeRoom, socket, roomId, context);

    return { success: true, data: { id: producer.id } };
  },
);

// 4. Consume — uses cluster to resolve piped producer IDs
const audioConsumeHandler = createHandler(
  "audio:consume",
  audioConsumeSchema,
  async (payload, socket, context) => {
    const { roomId, transportId, producerId, rtpCapabilities } = payload;
    const cluster = context.roomManager.getRoom(roomId);
    if (!cluster) {
      return { success: false, error: Errors.ROOM_NOT_FOUND };
    }

    if (isOnHlsTier(roomId, socket.id, cluster, context)) {
      return { success: false, error: Errors.CANNOT_CONSUME };
    }

    // A video consumer here would get an audio ClientLeg (quality registry + RTP sweep).
    if (cluster.isVideoProducer(producerId)) {
      return { success: false, error: Errors.CANNOT_CONSUME };
    }

    // Check if the source producer can be consumed on THIS listener's
    // distribution router (not router[0] — piped sets can diverge on failure)
    if (
      !cluster.canConsume(
        transportId,
        producerId,
        rtpCapabilities as mediasoup.types.RtpCapabilities,
      )
    ) {
      return { success: false, error: Errors.CANNOT_CONSUME };
    }

    // As on the produce path: the ClientLeg opts this listener leg into
    // audio-quality sampling and carries no metric-label identity.
    const consumer = await cluster.consume(
      transportId,
      producerId,
      rtpCapabilities as mediasoup.types.RtpCapabilities,
      { roomId, userId: String(socket.data.user.id) },
    );

    return {
      success: true,
      data: {
        id: consumer.id,
        producerId: consumer.producerId,
        kind: consumer.kind,
        rtpParameters: consumer.rtpParameters,
      },
    };
  },
);

// 5. Resume (Audio)
const consumerResumeHandler = createHandler(
  "consumer:resume",
  consumerResumeSchema,
  async (payload, socket, context) => {
    const { roomId, consumerId } = payload;
    // GATE
    const cluster = context.roomManager.getRoom(roomId);
    if (!cluster) {
      return { success: false, error: Errors.ROOM_NOT_FOUND };
    }
    // Bare predicate, not isRoomMember: this GATE stays pure. Not in the Room
    // reads as "not found" too, so no refusal tells which consumer ids exist.
    const inRoom = socket.rooms.has(roomId);
    const consumer = inRoom
      ? findOwnedConsumer(cluster, consumerId, socket, context)
      : undefined;
    if (!consumer) {
      // REACT
      const reason = inRoom ? "not_owned" : "not_in_room";
      if (!seenRecently(`resume-refused|${socket.id}|${reason}`)) {
        logger.warn(
          { roomId, consumerId, userId: socket.data.user.id, socketId: socket.id, reason },
          "consumer:resume refused",
        );
      }
      return { success: false, error: Errors.CONSUMER_NOT_FOUND };
    }

    // EXECUTE
    await consumer.resume();
    return { success: true };
  },
);

// 6. Self Mute — pauses producer server-side (stops all downstream consumers)
const selfMuteHandler = createHandler(
  "audio:selfMute",
  selfMuteSchema,
  async (payload, socket, context) => {
    const { roomId, producerId } = payload;
    const cluster = context.roomManager.getRoom(roomId);
    const producer = cluster?.getProducer(producerId);

    // A camera producer is not an audio producer: no pause, no seat:userMuted.
    if (!producer || producer.kind === "video") {
      return { success: false, error: Errors.PRODUCER_NOT_FOUND };
    }

    if (producer.appData.userId !== socket.data.user.id) {
      return { success: false, error: Errors.NOT_PRODUCER_OWNER };
    }

    // realtime-09: in broadcast mode the producer must stay LIVE so its HLS mix
    // input never dies — a paused (RTP-less) producer freezes the sample-synchronous
    // amix for ALL Listeners. The client mutes the mic locally; Opus DTX keeps the
    // stream audible-silent. Interactive mode keeps the server-side pause as before.
    const feedsHls =
      context.broadcastController.isBroadcasting(roomId) ||
      (cluster?.kind === "livestream" && context.livestreamHls.isPublishing(roomId));
    if (!feedsHls) {
      await producer.pause();
    }
    logger.debug(
      { producerId, userId: socket.data.user.id },
      "Producer paused (self-mute)",
    );

    // Notify room so frontend can update UI (cascade-aware)
    broadcastToRoom(socket.nsp, roomId, "seat:userMuted", {
      userId: socket.data.user.id,
      isMuted: true,
      selfMuted: true,
    }, context.cascadeRelay);

    // reconcile the mix (no-op in broadcast since the producer stays
    // resumed; matters if a pause happened just before a flip).
    context.broadcastController.onSpeakerChange(roomId);

    return { success: true };
  },
);

// 7. Self Unmute — resumes producer server-side
const selfUnmuteHandler = createHandler(
  "audio:selfUnmute",
  selfMuteSchema,
  async (payload, socket, context) => {
    const { roomId, producerId } = payload;
    const cluster = context.roomManager.getRoom(roomId);
    const producer = cluster?.getProducer(producerId);

    // A camera producer is not an audio producer: no resume, no seat:userMuted.
    if (!producer || producer.kind === "video") {
      return { success: false, error: Errors.PRODUCER_NOT_FOUND };
    }

    if (producer.appData.userId !== socket.data.user.id) {
      return { success: false, error: Errors.NOT_PRODUCER_OWNER };
    }

    // Always resume: a no-op when already live (broadcast self-mute never paused),
    // and it recovers a producer that was paused (self-muted) just before a flip
    // so the speaker rejoins the broadcast mix on unmute.
    await producer.resume();
    logger.debug(
      { producerId, userId: socket.data.user.id },
      "Producer resumed (self-unmute)",
    );

    // Notify room so frontend can update UI (cascade-aware)
    broadcastToRoom(socket.nsp, roomId, "seat:userMuted", {
      userId: socket.data.user.id,
      isMuted: false,
      selfMuted: true,
    }, context.cascadeRelay);

    // a resumed producer (re)enters the broadcast mix.
    context.broadcastController.onSpeakerChange(roomId);

    // Reverse-pipe self-heal (long-mute audio loss): on an edge, the reverse
    // pipe to origin is built once at audio:produce and has no liveness
    // monitor. If it died or never finalized during a long mute, resume alone
    // leaves cross-instance listeners silent. setupReversePipe is idempotent
    // (healthy cached entry → no-op), so re-kick it fire-and-forget here.
    const coordinator = context.cascadeCoordinator;
    if (coordinator?.isEdgeRoom(roomId) && cluster) {
      void retryAsync(
        () => coordinator.setupReversePipe(roomId, producer, cluster, socket.data.user.id),
        { attempts: 3, baseDelayMs: 500, accept: (r) => Boolean(r) },
      )
        .then((result) => {
          if (!result) {
            reactError(
              new Error("reverse pipe self-heal exhausted retries"),
              { roomId, producerId, userId: socket.data.user.id, attempts: 3, trigger: "selfUnmute" },
              "selfUnmute reverse-pipe self-heal failed after retries — cross-instance listeners may stay silent",
              { level: "warn" },
            );
          }
        })
        .catch((err) => {
          reactError(err, { roomId, producerId }, "selfUnmute reverse-pipe self-heal threw after retries", { level: "error" });
        });
    }

    return { success: true };
  },
);

/** Only while the entry still names this producer: a newer one must stay tracked. */
function untrackProducer(
  client: ClientData | undefined,
  source: string,
  producerId: string,
): void {
  if (!client || client.producers.get(source) !== producerId) return;
  client.producers.delete(source);
  client.isSpeaker = client.producers.size > 0;
}

// EXECUTE — drops a producer that was registered but must not go live. The Room
// is told although it was never announced: a joiner may already hold its id.
function abandonProducer(
  producer: mediasoup.types.Producer,
  client: ClientData | undefined,
  source: string,
  socket: Socket,
  roomId: string,
  context: AppContext,
): void {
  const userId = socket.data.user.id;
  untrackProducer(client, source, producer.id);

  if (producer.closed) {
    // A second audio:producerClosed is not wanted, but the mix may still hold it.
    context.broadcastController.onSpeakerChange(roomId);
    return;
  }

  producer.close();
  logger.info(
    { roomId, userId, source, producerId: producer.id },
    "Producer closed before it went live — Seat lost or replaced by a newer one",
  );
  announceProducersClosed([producer.id], roomId, userId, context);
}

// REACT-stage helpers

export function reactOnProducerClose(
  producer: mediasoup.types.Producer,
  client: ClientData | undefined,
  source: string,
  isEdgeRoom: boolean,
  socket: Socket,
  roomId: string,
  context: AppContext,
): void {
  producer.on("transportclose", () => {
    untrackProducer(client, source, producer.id);
    if (!producer.closed) producer.close();

    // Tear down the reverse pipe if we opened one. Origin will then close
    // its inbound transport (which closes its producer and cascades
    // audio:producerClosed to all listeners).
    if (isEdgeRoom && context.cascadeCoordinator) {
      context.cascadeCoordinator
        .closeReversePipe(roomId, producer.id)
        .catch((err) =>
          reactError(err, { roomId, edgeProducerId: producer.id }, "closeReversePipe failed"),
        );
    }

    // Notify the room (incl. cross-region edges) so listener consumers
    // get cleanup. Cascade-aware emit.
    emitToRoom(socket, roomId, "audio:producerClosed", {
      producerId: producer.id,
      userId: socket.data.user.id as number,
    }, context.cascadeRelay);

    // speaker gone → drop it from the broadcast mix (restart FFmpeg
    // on the reduced set; a dead RTP input would otherwise freeze amix).
    context.broadcastController.onSpeakerChange(roomId);
  });
}

/**
 * REACT — retire the producer a re-produce is about to displace.
 *
 * `audio:produce` tracks one producer per
 * `source`, so a second produce for the same source replaces the map entry. It
 * used to replace it silently: the first producer stayed open and stayed piped
 * to every distribution router, so the room heard that speaker twice, and no
 * client-side fix could reach it — the orphan belongs to the server.
 *
 * ⛔ Do NOT "fix" this by rejecting the second produce instead. Seat-reclaim
 * after a reconnect legitimately re-produces for the same source while the old
 * entry is still tracked (the old transport has not necessarily closed yet), so
 * rejecting would leave a reconnecting speaker permanently muted — a worse
 * failure than the echo.
 *
 * 🔴 `producer.close()` fires the observer's `close`, NOT the public
 * `transportclose`, so `reactOnProducerClose` does not run for this path. Every
 * side effect it would have done is therefore done here explicitly. The
 * exception is `onSpeakerChange`, which the produce handler already calls after
 * this returns — one call covers both the removal and the addition.
 *
 * Piped copies on the distribution routers need no action: mediasoup cascades
 * a source-producer close to its pipe consumers, which closes the piped
 * producers natively.
 */
function closeDisplacedProducer(
  client: ClientData,
  source: string,
  newProducerId: string,
  socket: Socket,
  roomId: string,
  context: AppContext,
): void {
  const displacedId = client.producers.get(source);
  if (!displacedId || displacedId === newProducerId) {
    return;
  }

  const displaced = context.roomManager.getRoom(roomId)?.getProducer(displacedId);
  if (!displaced || displaced.closed) {
    return;
  }

  displaced.close();

  logger.info(
    { userId: client.userId, displacedProducerId: displacedId, newProducerId, source, roomId },
    "Closed displaced producer on re-produce",
  );

  // Listeners hold a consumer for the old producer; without this they keep a
  // live <audio> element that no longer has a producer behind it.
  emitToRoom(
    socket,
    roomId,
    "audio:producerClosed",
    { producerId: displacedId, userId: socket.data.user.id as number },
    context.cascadeRelay,
  );

  // Mirrors reactOnProducerClose: an edge room opened a reverse pipe for this
  // producer, and origin only tears its side down when we close ours.
  if (context.cascadeCoordinator?.isEdgeRoom(roomId)) {
    context.cascadeCoordinator
      .closeReversePipe(roomId, displacedId)
      .catch((err) =>
        reactError(err, { roomId, edgeProducerId: displacedId }, "closeReversePipe failed for displaced producer"),
      );
  }
}

export const mediaHandler = (socket: Socket, context: AppContext) => {
  socket.on("transport:create", transportCreateHandler(socket, context));
  socket.on("transport:connect", transportConnectHandler(socket, context));
  socket.on("transport:restartIce", transportRestartIceHandler(socket, context));
  socket.on("audio:produce", audioProduceHandler(socket, context));
  socket.on("audio:consume", audioConsumeHandler(socket, context));
  socket.on("consumer:resume", consumerResumeHandler(socket, context));
  socket.on("audio:selfMute", selfMuteHandler(socket, context));
  socket.on("audio:selfUnmute", selfUnmuteHandler(socket, context));
};
