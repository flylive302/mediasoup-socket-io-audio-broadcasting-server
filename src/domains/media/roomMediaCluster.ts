/**
 * RoomMediaCluster — Multi-router room media management
 *
 * Uses mediasoup's pipeToRouter() to distribute listeners across
 * multiple CPU cores for unlimited listeners per room.
 *
 * Architecture:
 *   Source Router (1) — speakers produce here
 *   Distribution Routers (N) — listeners consume here, each on a separate worker
 *   Pipe Transports — bridge producers from source to distribution routers
 */
import * as mediasoup from "mediasoup";
import type { Logger } from "@src/infrastructure/logger.js";
import type { WorkerManager } from "@src/infrastructure/worker.manager.js";
import { config } from "@src/config/index.js";
import { metrics } from "@src/infrastructure/metrics.js";
import { retryAsync } from "@src/shared/retry.js";
import { reactError } from "@src/shared/react-error.js";
import { RouterManager, type ClientLegHandle } from "./routerManager.js";
import type { ClientLeg } from "./quality/scoreRegistry.js";
import {
  AUDIO_ROOM_MEDIA_PROFILE,
  type RoomMediaProfile,
} from "./room-media-profile.js";
import type { RoomKind } from "@src/integrations/laravelClient.js";

interface DistributionRouter {
  routerManager: RouterManager;
  listenerCount: number;
  /** Maps sourceProducerId → pipedProducerId on this distribution router */
  pipedProducerMap: Map<string, string>;
}

export class RoomMediaCluster {
  private sourceRouter: RouterManager | null = null;

  private readonly distributionRouters: DistributionRouter[] = [];

  /**
   * in-flight distribution-router creation. A burst of N concurrent
   * listeners would otherwise each see "no router with capacity" and spawn
   * its own router (N routers instead of 1, exhausting workers). Concurrent
   * callers needing a new router await this single promise instead.
   */
  private pendingDistRouter: Promise<DistributionRouter> | null = null;

  /** Maps transportId → which DistributionRouter owns it (O(1) lookup) */
  private readonly transportOwnership = new Map<string, DistributionRouter>();

  /** Maps consumerId → DistributionRouter for O(1) lookup */
  private readonly consumerOwnership = new Map<string, DistributionRouter>();

  /** Tracks sourceProducerIds for piping to new distribution routers */
  private readonly sourceProducerIds: Set<string> = new Set();

  // Kept apart from sourceProducerIds: that set feeds getSourceProducers
  // (cascade edges pipe from it) and the audio mode gate.
  private readonly videoProducerIds: Set<string> = new Set();

  private readonly videoProducerByUser = new Map<
    number,
    mediasoup.types.Producer
  >();

  private activeSpeakerDetector: { stop(): void } | null = null;

  /** Every open client producer, also one that is not registered yet. */
  private readonly openProducers = new Set<mediasoup.types.Producer>();

  private onProducerClosed: (() => void) | null = null;

  constructor(
    private readonly workerManager: WorkerManager,
    private readonly logger: Logger,
    private readonly profile: RoomMediaProfile = AUDIO_ROOM_MEDIA_PROFILE,
  ) {}

  get supportsVideo(): boolean {
    return this.profile.supportsVideo;
  }

  get kind(): RoomKind {
    return this.profile.kind;
  }

  // Public Accessors (RouterManager-compatible interface)

  get router(): mediasoup.types.Router | null {
    return this.sourceRouter?.router ?? null;
  }

  get audioObserver(): mediasoup.types.AudioLevelObserver | null {
    return this.sourceRouter?.audioObserver ?? null;
  }

  get worker(): mediasoup.types.Worker {
    if (!this.sourceRouter) throw new Error("Cluster not initialized");
    return this.sourceRouter.worker;
  }

  getWorkerPids(): number[] {
    const pids: number[] = [];
    if (this.sourceRouter) pids.push(this.sourceRouter.worker.pid);
    for (const dist of this.distributionRouters) {
      pids.push(dist.routerManager.worker.pid);
    }
    return pids;
  }

  getListenerCount(): number {
    return this.distributionRouters.reduce((sum, d) => sum + d.listenerCount, 0);
  }

  /**
   * every live client leg in this cluster.
   *
   * BOTH halves are required. Participant producers register on the source
   * router (`registerProducer`) and participant consumers register on a
   * distribution router (`consume`), so walking only one of them silently
   * drops an entire direction from the metric.
   */
  listClientLegs(): ClientLegHandle[] {
    const handles: ClientLegHandle[] = this.sourceRouter
      ? this.sourceRouter.listClientLegs()
      : [];

    for (const dist of this.distributionRouters) {
      handles.push(...dist.routerManager.listClientLegs());
    }

    return handles;
  }

  async initialize(): Promise<void> {
    const worker = this.workerManager.getLeastLoadedWorker();
    const webRtcServer = this.workerManager.getWebRtcServer(worker);

    this.sourceRouter = new RouterManager(
      worker,
      this.logger,
      webRtcServer,
      this.profile,
    );
    await this.sourceRouter.initialize();
    this.workerManager.incrementRouterCount(worker);

    this.logger.info(
      { workerPid: worker.pid },
      "RoomMediaCluster: source router initialized",
    );
  }

  setActiveSpeakerDetector(detector: { stop(): void }): void {
    this.activeSpeakerDetector = detector;
  }

  /** Runs once for each producer that closed, on every close path, also while the cluster closes. */
  setOnProducerClosed(callback: () => void): void {
    this.onProducerClosed = callback;
  }

  /**
   * Create a WebRTC transport.
   * - Speakers (isProducer=true) → source router
   * - Listeners (isProducer=false) → least-loaded distribution router
   */
  async createWebRtcTransport(
    isProducer: boolean,
  ): Promise<mediasoup.types.WebRtcTransport> {
    if (!this.sourceRouter) throw new Error("Cluster not initialized");

    if (isProducer) {
      const transport = await this.sourceRouter.createWebRtcTransport(true);
      // Producer transports don't belong to a DistributionRouter — skip ownership map
      return transport;
    }

    // Listeners consume on a distribution router. getOrCreateDistributionRouter
    // has ALREADY reserved a listener slot (incremented listenerCount) for us
    // — the slot must be reserved before the await, otherwise concurrent
    // callers all pass the capacity check against the same pre-increment value
    // and over-fill the router. Release the reservation if transport creation
    // fails (the close-observer handles the normal-lifecycle decrement).
    const distRouter = await this.getOrCreateDistributionRouter();
    let transport: mediasoup.types.WebRtcTransport;
    try {
      transport = await distRouter.routerManager.createWebRtcTransport(false);
    } catch (err) {
      distRouter.listenerCount = Math.max(0, distRouter.listenerCount - 1);
      throw err;
    }
    this.transportOwnership.set(transport.id, distRouter);

    transport.observer.on("close", () => {
      distRouter.listenerCount = Math.max(0, distRouter.listenerCount - 1);
      this.transportOwnership.delete(transport.id);
      this.logger.debug(
        { transportId: transport.id, listenerCount: distRouter.listenerCount },
        "RoomMediaCluster: listener transport closed, count decremented",
      );
    });

    this.logger.debug(
      {
        transportId: transport.id,
        distRouterIndex: this.distributionRouters.indexOf(distRouter),
        listenerCount: distRouter.listenerCount,
      },
      "RoomMediaCluster: listener transport created on distribution router",
    );

    return transport;
  }

  getTransport(
    transportId: string,
  ): mediasoup.types.WebRtcTransport | undefined {
    // Fast path: check distribution router ownership map (PERF-LOW-001)
    const dist = this.transportOwnership.get(transportId);
    if (dist) return dist.routerManager.getTransport(transportId);

    // Fallback: check source router (producer transports)
    return this.sourceRouter?.getTransport(transportId);
  }

  /**
   * Makes a new producer count for `isSending`. Registering does it too, but a producer that
   * replaces another is registered only after the old one closed: call this before that close.
   */
  trackProducer(producer: mediasoup.types.Producer): void {
    if (producer.closed || this.openProducers.has(producer)) return;
    this.openProducers.add(producer);
    producer.observer.on("close", () => {
      this.openProducers.delete(producer);
      this.onProducerClosed?.();
    });
  }

  /**
   * Register a producer on the source router and pipe it to all
   * existing distribution routers.
   *
   * @param clientLeg pass ONLY for a real participant's mic/music producer.
   * The reverse-pipe finalize path (`api/internal.ts`) and the edge
   * forward-pipe path (`cascade/edge-pipe-lifecycle.ts`) omit it so relay
   * legs stay out of audio-quality sampling.
   */
  async registerProducer(
    producer: mediasoup.types.Producer,
    clientLeg?: ClientLeg,
  ): Promise<void> {
    if (!this.sourceRouter) throw new Error("Cluster not initialized");

    this.trackProducer(producer);
    this.sourceRouter.registerProducer(producer, clientLeg);
    // A dead id left here makes every later distribution router fail to pipe it,
    // and with that every new listener's join. A producer that is already closed
    // fires no more events, so it is never added.
    if (!producer.closed) {
      this.sourceProducerIds.add(producer.id);
      producer.observer.on("close", () => {
        this.sourceProducerIds.delete(producer.id);
      });
    }

    await this.pipeProducerToAllDistributionRouters(producer.id);
  }

  /**
   * No ClientLeg on purpose: a video producer must never reach the
   * audio-quality score observers or the RTP sweep.
   */
  async registerVideoProducer(
    producer: mediasoup.types.Producer,
    userId: number,
  ): Promise<mediasoup.types.Producer | undefined> {
    if (!this.sourceRouter) throw new Error("Cluster not initialized");

    this.trackProducer(producer);
    this.sourceRouter.registerProducer(producer);
    this.videoProducerIds.add(producer.id);
    // observer close fires on every close path, including a bare close();
    // a stale id would make every later distribution router fail to pipe it.
    producer.observer.on("close", () => {
      this.videoProducerIds.delete(producer.id);
      // A displaced producer closing late must not drop its successor's entry.
      if (this.videoProducerByUser.get(userId) === producer) {
        this.videoProducerByUser.delete(userId);
      }
    });

    await this.pipeProducerToAllDistributionRouters(producer.id);

    // Closed while piping: its close handler already ran, so recording it
    // now would leave a dead entry that displaces the user's live producer.
    if (producer.closed) return undefined;

    const previous = this.videoProducerByUser.get(userId);
    this.videoProducerByUser.set(userId, producer);
    return previous && !previous.closed ? previous : undefined;
  }

  /** The user's open picture; a paused one counts. */
  getVideoProducerOf(userId: number): mediasoup.types.Producer | undefined {
    const producer = this.videoProducerByUser.get(userId);
    return producer && !producer.closed ? producer : undefined;
  }

  getVideoProducerIdOf(userId: number): string | null {
    return this.getVideoProducerOf(userId)?.id ?? null;
  }

  /** Any open producer of the user: mic, music or picture, muted or not. */
  isSending(userId: number): boolean {
    return [...this.openProducers].some(
      (producer) => !producer.closed && String(producer.appData.userId) === String(userId),
    );
  }

  closeVideoProducerOf(userId: number): boolean {
    const producer = this.videoProducerByUser.get(userId);
    this.videoProducerByUser.delete(userId);
    if (!producer || producer.closed) return false;
    producer.close();
    return true;
  }

  // False means "not known to be video", never "known to be audio": a
  // cascade-piped audio producer is not on this cluster's source router.
  isVideoProducer(producerId: string): boolean {
    return this.videoProducerIds.has(producerId);
  }

  getProducer(producerId: string): mediasoup.types.Producer | undefined {
    return this.sourceRouter?.getProducer(producerId);
  }

  // A mic piped in from another instance is not the user's own to close here: a
  // reverse pipe is flagged, a forward pipe carries no appData.
  openMicsOf(userId: number): mediasoup.types.Producer[] {
    return [...this.sourceProducerIds]
      .map((id) => this.sourceRouter?.getProducer(id))
      .filter((p) => p !== undefined)
      .filter(
        (p) =>
          !p.closed &&
          p.appData.source === "mic" &&
          p.appData.viaReversePipe !== true &&
          String(p.appData.userId) === String(userId),
      );
  }

  /**
   * count of live, RESUMED audio source producers — i.e. speakers
   * actually emitting RTP right now (paused = manager-muted = no RTP). This is the
   * exact set the broadcast SpeakerMixer feeds FFmpeg, so it's the authoritative
   * "is anyone broadcastable?" signal used to gate the interactive→broadcast flip:
   * flipping a Room to broadcast with zero speakers means clients fetch an HLS
   * manifest that can never exist (no FFmpeg) → a permanent master.m3u8 404.
   *
   * On the origin this includes cascade reverse-piped edge speakers (registered
   * locally via /internal/pipe/reverse-finalize), so it reflects the whole Room.
   */
  getResumedAudioProducerCount(): number {
    if (!this.sourceRouter) return 0;
    let count = 0;
    for (const id of this.sourceProducerIds) {
      const p = this.sourceRouter.getProducer(id);
      if (p && !p.closed && p.kind === "audio" && !p.paused) count++;
    }
    return count;
  }

  /**
   * List all live source producers with their owning userId.
   * Used by /internal/room/:id/producers so an attaching edge can fetch the
   * speaker set on join and pipe each before serving listeners.
   */
  getSourceProducers(): Array<{
    producerId: string;
    userId: number;
    kind: mediasoup.types.MediaKind;
    source: string;
  }> {
    if (!this.sourceRouter) return [];
    const out: Array<{
      producerId: string;
      userId: number;
      kind: mediasoup.types.MediaKind;
      source: string;
    }> = [];
    for (const id of this.sourceProducerIds) {
      const p = this.sourceRouter.getProducer(id);
      if (p && !p.closed) {
        out.push({
          producerId: p.id,
          userId: p.appData.userId as number,
          kind: p.kind,
          // dj-talk-over/01+07: coerce to the two-value contract. Reverse-pipe
          // producers now carry real mic/music in appData.source too (their
          // "reverse-pipe" marker moved to viaReversePipe) — anything that
          // isn't explicitly "music" (undefined, future markers) must read as
          // "mic", never leak a third value to callers.
          source: p.appData.source === "music" ? "music" : "mic",
        });
      }
    }
    return out;
  }

  /**
   * Check if a listener can consume the given source producer on the
   * distribution router that owns the listener's transport.
   *
   * Checking router[0] as a proxy (old assumption: "all routers
   * have identical piped sets") gave false positives exactly when a pipe to
   * ONE router had failed — canConsume said yes, consume() then threw
   * "not piped" for that router's listeners only (asymmetric audibility).
   */
  canConsume(
    transportId: string,
    sourceProducerId: string,
    rtpCapabilities: mediasoup.types.RtpCapabilities,
  ): boolean {
    const dist = this.findDistributionRouterForTransport(transportId);
    if (!dist) return false;

    const pipedId = dist.pipedProducerMap.get(sourceProducerId);
    if (!pipedId || !dist.routerManager.router) return false;

    return dist.routerManager.router.canConsume({
      producerId: pipedId,
      rtpCapabilities,
    });
  }

  /**
   * Create a consumer on a distribution router for the given source producer.
   * Resolves the piped producer ID and creates the consumer on the correct router.
   *
   * `appData.transportId` lets a later request prove the consumer is on one of
   * the caller's own transports (mediasoup does not expose a consumer's transport).
   */
  async consume(
    transportId: string,
    sourceProducerId: string,
    rtpCapabilities: mediasoup.types.RtpCapabilities,
    clientLeg?: ClientLeg,
    preferredLayers?: mediasoup.types.ConsumerLayers,
  ): Promise<mediasoup.types.Consumer> {
    const dist = this.findDistributionRouterForTransport(transportId);
    if (!dist) {
      throw new Error(
        `Transport ${transportId} not found on any distribution router`,
      );
    }

    // Resolve the piped producer ID on this distribution router
    const pipedProducerId = dist.pipedProducerMap.get(sourceProducerId);
    if (!pipedProducerId) {
      throw new Error(
        `Producer ${sourceProducerId} not piped to distribution router`,
      );
    }

    const transport = dist.routerManager.getTransport(transportId);
    if (!transport) {
      throw new Error(`Transport ${transportId} not found`);
    }

    const consumer = await transport.consume({
      producerId: pipedProducerId,
      rtpCapabilities,
      paused: true,
      ...(preferredLayers ? { preferredLayers } : {}),
      appData: { sourceProducerId, transportId },
    });

    this.consumerOwnership.set(consumer.id, dist);
    const cleanup = () => {
      this.consumerOwnership.delete(consumer.id);
      if (!consumer.closed) consumer.close();
    };
    consumer.on("transportclose", cleanup);
    consumer.on("producerclose", cleanup);

    dist.routerManager.registerConsumer(consumer, clientLeg);

    return consumer;
  }

  getConsumer(consumerId: string): mediasoup.types.Consumer | undefined {
    // Fast path: check ownership map
    const dist = this.consumerOwnership.get(consumerId);
    if (dist) return dist.routerManager.getConsumer(consumerId);

    // Fallback: linear scan (for consumers created before ownership tracking)
    for (const d of this.distributionRouters) {
      const c = d.routerManager.getConsumer(consumerId);
      if (c) return c;
    }
    return undefined;
  }



  /**
   * Get the least loaded distribution router, or create a new one
   * if all are at capacity.
   */
  private async getOrCreateDistributionRouter(): Promise<DistributionRouter> {
    // scan + reserve synchronously. There is NO await between the
    // capacity check and the increment, so the slot reservation is atomic
    // relative to other callers (JS is single-threaded). Caller must release
    // the slot if it fails to use it.
    for (const dist of this.distributionRouters) {
      if (dist.listenerCount < config.MAX_LISTENERS_PER_DISTRIBUTION_ROUTER) {
        dist.listenerCount++;
        return dist;
      }
    }

    // None with capacity — coalesce concurrent creation so a burst
    // creates ONE new router, not one per caller.
    if (!this.pendingDistRouter) {
      this.pendingDistRouter = this.createDistributionRouter().finally(() => {
        this.pendingDistRouter = null;
      });
    }
    const created = await this.pendingDistRouter;

    // The coalesced router may already be full if the burst exceeds one
    // router's capacity. Re-check + reserve synchronously; recurse (which
    // re-coalesces) to spin up another only when this one is genuinely full.
    if (created.listenerCount < config.MAX_LISTENERS_PER_DISTRIBUTION_ROUTER) {
      created.listenerCount++;
      return created;
    }
    return this.getOrCreateDistributionRouter();
  }

  private async createDistributionRouter(): Promise<DistributionRouter> {
    if (!this.sourceRouter?.router) {
      throw new Error("Source router not initialized");
    }

    // MUST be a different worker than the source router's —
    // pipeToRouter reuses the source producer's id for the pipe producer, and
    // ids are worker-global, so a same-worker pipe always throws
    // "Channel request handler with ID … already exists".
    const worker = this.workerManager.getLeastLoadedWorker(
      this.sourceRouter.worker.pid,
    );
    const webRtcServer = this.workerManager.getWebRtcServer(worker);

    const routerManager = new RouterManager(
      worker,
      this.logger,
      webRtcServer,
      this.profile,
    );
    await routerManager.initialize();
    this.workerManager.incrementRouterCount(worker);

    const dist: DistributionRouter = {
      routerManager,
      listenerCount: 0,
      pipedProducerMap: new Map(),
    };

    // Pipe all existing source producers to this new distribution router.
    // All-or-nothing: a router missing even one speaker gives its listeners
    // a silently incomplete room, so on failure tear the router down and
    // rethrow — the joining listener fails loudly and retries.
    const toPipe = [...this.sourceProducerIds, ...this.videoProducerIds];
    try {
      for (const sourceProducerId of toPipe) {
        await this.pipeProducerToDistributionRouter(sourceProducerId, dist);
      }
    } catch (err) {
      await routerManager.close();
      this.workerManager.decrementRouterCount(worker);
      throw err;
    }

    this.distributionRouters.push(dist);

    this.logger.info(
      {
        distIndex: this.distributionRouters.length - 1,
        workerPid: worker.pid,
        pipedProducers: toPipe.length,
      },
      "RoomMediaCluster: distribution router created",
    );

    return dist;
  }

  private async pipeProducerToAllDistributionRouters(
    sourceProducerId: string,
  ): Promise<void> {
    const promises = this.distributionRouters.map((dist) =>
      this.pipeProducerToDistributionRouter(sourceProducerId, dist),
    );
    await Promise.all(promises);
  }

  private async pipeProducerToDistributionRouter(
    sourceProducerId: string,
    dist: DistributionRouter,
  ): Promise<void> {
    const sourceRouter = this.sourceRouter?.router;
    const distRouter = dist.routerManager.router;
    if (!sourceRouter || !distRouter) {
      reactError(
        new Error("routers not ready"),
        {},
        "Cannot pipe: routers not ready",
        { level: "warn", logger: this.logger },
      );
      return;
    }

    try {
      // Transient pipe failures (worker churn, in-flight transport teardown)
      // must not leave a speaker permanently inaudible on this router — retry
      // before giving up (asymmetric audibility).
      const { pipeProducer } = await retryAsync(
        () =>
          sourceRouter.pipeToRouter({
            producerId: sourceProducerId,
            router: distRouter,
          }),
        {
          // "handler already exists" = the pipe producer is
          // half-created (partial first attempt or same-worker collision) —
          // repeating the identical call can only collide again. Fail fast so
          // the caller tears the router down and the client retries cleanly.
          shouldRetry: (err) =>
            !(err instanceof Error && err.message.includes("already exists")),
        },
      );

      if (pipeProducer) {
        dist.pipedProducerMap.set(sourceProducerId, pipeProducer.id);

        // Clean up mapping when piped producer closes
        const pipedProducerMap = dist.pipedProducerMap;
        pipeProducer.on("transportclose", () => {
          pipedProducerMap.delete(sourceProducerId);
        });

        this.logger.debug(
          {
            sourceProducerId,
            pipedProducerId: pipeProducer.id,
          },
          "RoomMediaCluster: producer piped to distribution router",
        );
      }
      metrics.distPipeSetup.inc({ result: "success" });
    } catch (err) {
      // Key MUST be `err` (not `error`) so Pino's Error serializer runs — otherwise
      // the Error serializes to `{}` and the real cause is lost (see the 2026-07-06
      // num-workers pipe bug: this exact failure was invisible for hours).
      this.logger.error(
        { err, sourceProducerId },
        "RoomMediaCluster: failed to pipe producer",
      );
      metrics.distPipeSetup.inc({ result: "failure" });
      // Rethrow: a producer missing from one distribution router means some
      // listeners silently can't hear this speaker while others can. Callers
      // treat pipe setup as all-or-nothing (close the producer / fail the
      // join) so the client retries instead of half-working.
      throw err;
    }
  }

  async close(): Promise<void> {
    if (this.activeSpeakerDetector) {
      this.activeSpeakerDetector.stop();
      this.activeSpeakerDetector = null;
    }

    for (const dist of this.distributionRouters) {
      try {
        await dist.routerManager.close();
        this.workerManager.decrementRouterCount(dist.routerManager.worker);
      } catch {
        // Worker may already be dead
      }
    }
    this.distributionRouters.length = 0;

    if (this.sourceRouter) {
      try {
        await this.sourceRouter.close();
        this.workerManager.decrementRouterCount(this.sourceRouter.worker);
      } catch {
        // Worker may already be dead
      }
      this.sourceRouter = null;
    }

    this.transportOwnership.clear();
    this.sourceProducerIds.clear();
    this.videoProducerIds.clear();
    this.videoProducerByUser.clear();
    this.openProducers.clear();
    this.consumerOwnership.clear();
  }

  private findDistributionRouterForTransport(
    transportId: string,
  ): DistributionRouter | undefined {
    return this.transportOwnership.get(transportId);
  }
}
