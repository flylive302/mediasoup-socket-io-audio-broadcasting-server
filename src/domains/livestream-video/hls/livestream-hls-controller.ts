import type { Logger } from "pino";
import { reactError } from "@src/shared/react-error.js";
import { WEBRTC_PLAYBACK, type LivestreamPlayback } from "./playback.js";

/** The last HLS Viewer left: keep the packager this long for the next one. */
export const LAST_VIEWER_GRACE_MS = 30_000;
/** Between two looks at what the Host sends. */
export const CHECK_INTERVAL_MS = 1_000;
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 30_000;
/** A packager that ran this long was healthy: its failure starts the retry delays anew. */
const HEALTHY_RUN_MS = 60_000;

/** What the Host sends now. */
export interface HostInputs {
  videoProducerId: string;
  /** Null while the Host's mic is closed or muted. */
  audioProducerId: string | null;
}

export interface PackagerLike {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface PackagerHandle {
  packager: PackagerLike;
  /** Playable once `onLive` was called. */
  url: string;
}

export interface LivestreamHlsDeps {
  enabled: boolean;
  /** Null = nothing to package: no picture, or the Host is away. Local reads only. */
  hostInputs(roomId: string): HostInputs | null;
  /** Rejects when it cannot be known. */
  isStoredPrivate(roomId: string): Promise<boolean>;
  createPackager(
    roomId: string,
    inputs: HostInputs,
    events: { onLive(): void; onFailed(reason: string): void },
  ): PackagerHandle;
  /** To these sockets of this box only. */
  emit(
    socketIds: string[],
    event: "room:playbackChanged",
    payload: { roomId: string; playback: LivestreamPlayback },
  ): void;
  logger: Logger;
}

interface Session {
  readonly inputs: HostInputs;
  handle: PackagerHandle | null;
  startedAtMs: number;
  /** Failed, or no longer what the Room needs: it only waits for its stop. */
  ending: boolean;
}

interface RoomEntry {
  readonly viewers: Set<string>;
  session: Session | null;
  /** What the Viewers were told last. */
  url: string | null;
  graceTimer: NodeJS.Timeout | null;
  readonly checkTimer: NodeJS.Timeout;
  failures: number;
  retryAtMs: number;
  /** How often a lock or unlock was heard. */
  lockChanges: number;
  closed: boolean;
}

/** The HLS audience of each Livestream Room, and the one packager that serves it. */
export class LivestreamHlsController {
  private readonly rooms = new Map<string, RoomEntry>();
  private readonly privateRooms = new Set<string>();
  /** Serialises start and stop per Room. */
  private readonly chains = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(private readonly deps: LivestreamHlsDeps) {}

  get enabled(): boolean {
    return this.deps.enabled && !this.stopped;
  }

  addViewer(roomId: string, socketId: string): void {
    if (!this.enabled) return;
    const entry = this.rooms.get(roomId) ?? this.open(roomId);
    entry.viewers.add(socketId);
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    entry.graceTimer = null;
    this.check(roomId, entry);
  }

  /** Any socket that left any Room; most are not HLS Viewers. */
  removeViewer(roomId: string, socketId: string): void {
    const entry = this.rooms.get(roomId);
    if (!entry?.viewers.delete(socketId) || entry.viewers.size > 0) return;
    entry.graceTimer = setTimeout(() => this.close(roomId), LAST_VIEWER_GRACE_MS);
    entry.graceTimer.unref();
  }

  isHlsViewer(roomId: string, socketId: string): boolean {
    return this.rooms.get(roomId)?.viewers.has(socketId) ?? false;
  }

  viewerCount(roomId: string): number {
    return this.rooms.get(roomId)?.viewers.size ?? 0;
  }

  playbackOf(roomId: string, socketId: string): LivestreamPlayback {
    if (!this.isHlsViewer(roomId, socketId)) return { ...WEBRTC_PLAYBACK };
    return { tier: "hls", hlsUrl: this.rooms.get(roomId)?.url ?? null };
  }

  /** While true, the Host's sound must keep flowing: a paused producer stalls the packager. */
  isPublishing(roomId: string): boolean {
    const session = this.rooms.get(roomId)?.session;
    return session !== null && session !== undefined && !session.ending;
  }

  isPrivate(roomId: string): boolean {
    return this.privateRooms.has(roomId);
  }

  /** The Host went away, came back, or changed what they send. */
  onHostChanged(roomId: string): void {
    const entry = this.rooms.get(roomId);
    if (entry) this.check(roomId, entry);
  }

  /** A playlist is open to anyone with its URL, so a private Room must have none. */
  onPrivateChanged(roomId: string, isPrivate: boolean): void {
    if (!this.enabled) return;
    if (isPrivate) this.privateRooms.add(roomId);
    else this.privateRooms.delete(roomId);
    const entry = this.rooms.get(roomId);
    if (!entry) return;
    entry.lockChanges++;
    this.check(roomId, entry);
  }

  onRoomClosed(roomId: string): void {
    this.privateRooms.delete(roomId);
    this.close(roomId);
  }

  /** Before the process ends: stops every packager and takes no new Viewer. */
  stopAll(): void {
    this.stopped = true;
    for (const roomId of [...this.rooms.keys()]) this.onRoomClosed(roomId);
  }

  /** Resolves once no Room (or not this one) has a start or stop running or queued. Uncapped. */
  async whenIdle(roomId?: string): Promise<void> {
    if (roomId !== undefined) {
      while (this.chains.has(roomId)) await this.chains.get(roomId);
      return;
    }
    while (this.chains.size > 0) await Promise.all(this.chains.values());
  }

  private open(roomId: string): RoomEntry {
    const entry: RoomEntry = {
      viewers: new Set(),
      session: null,
      url: null,
      graceTimer: null,
      // Covers what has no signal of its own: a mic that opened or was muted, a retry that is due.
      checkTimer: setInterval(() => {
        if (!this.chains.has(roomId)) this.check(roomId, entry);
      }, CHECK_INTERVAL_MS),
      failures: 0,
      retryAtMs: 0,
      lockChanges: 0,
      closed: false,
    };
    entry.checkTimer.unref();
    this.rooms.set(roomId, entry);
    return entry;
  }

  private close(roomId: string): void {
    const entry = this.rooms.get(roomId);
    if (!entry) return;
    entry.closed = true;
    clearInterval(entry.checkTimer);
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    this.endSession(roomId, entry);
    this.rooms.delete(roomId);
    this.enqueue(roomId, () => this.settle(roomId, entry));
  }

  private check(roomId: string, entry: RoomEntry): void {
    const { session } = entry;
    const needed = this.neededInputs(roomId, entry);
    if (session && !session.ending && !sameInputs(session.inputs, needed)) {
      this.endSession(roomId, entry);
    }
    if (entry.session?.ending || (needed && !entry.session)) {
      this.enqueue(roomId, () => this.settle(roomId, entry));
    }
  }

  private neededInputs(roomId: string, entry: RoomEntry): HostInputs | null {
    if (entry.closed || this.privateRooms.has(roomId)) return null;
    // Within the grace a running packager stays, but none is started for nobody.
    if (entry.viewers.size === 0 && !entry.session) return null;
    if (!entry.session && Date.now() < entry.retryAtMs) return null;
    return this.deps.hostInputs(roomId);
  }

  /** The Viewers first: cached segments would play on after the stop. */
  private endSession(roomId: string, entry: RoomEntry): void {
    if (entry.session) entry.session.ending = true;
    this.announce(roomId, entry, null);
  }

  private announce(roomId: string, entry: RoomEntry, url: string | null): void {
    if (entry.url === url) return;
    entry.url = url;
    if (entry.viewers.size === 0) return;
    this.deps.emit([...entry.viewers], "room:playbackChanged", {
      roomId,
      playback: { tier: "hls", hlsUrl: url },
    });
  }

  // EXECUTE
  private async settle(roomId: string, entry: RoomEntry): Promise<void> {
    if (entry.session?.ending) {
      const { handle } = entry.session;
      entry.session = null;
      await handle?.packager.stop();
      this.deps.logger.info({ roomId }, "Livestream packager stopped");
    }
    if (entry.session || !this.neededInputs(roomId, entry)) return;
    if (!(await this.syncStoredLock(roomId, entry))) return;
    // Asked again: the Host or the Room can be gone since the read began.
    const inputs = this.neededInputs(roomId, entry);
    if (inputs) await this.startSession(roomId, entry, inputs);
  }

  /** Takes over the stored flag, as a lock message can be lost. True = proven public. */
  private async syncStoredLock(roomId: string, entry: RoomEntry): Promise<boolean> {
    const { lockChanges } = entry;
    try {
      const isPrivate = await this.deps.isStoredPrivate(roomId);
      // The answer can be older than a change heard meanwhile, and that change queued a new look.
      if (entry.closed || entry.lockChanges !== lockChanges) return false;
      if (isPrivate) this.privateRooms.add(roomId);
      return !isPrivate;
    } catch (err) {
      // Fail closed: a public playlist of a locked Room is worse than a late one.
      entry.retryAtMs = Date.now() + RETRY_BASE_MS;
      reactError(err, { roomId }, "Livestream private flag read failed — no packager", {
        logger: this.deps.logger,
      });
      return false;
    }
  }

  private async startSession(
    roomId: string,
    entry: RoomEntry,
    inputs: HostInputs,
  ): Promise<void> {
    const session: Session = { inputs, handle: null, startedAtMs: Date.now(), ending: false };
    entry.session = session;
    try {
      const handle = this.deps.createPackager(roomId, inputs, {
        onLive: () => {
          if (session.ending || !session.handle) return;
          this.announce(roomId, entry, session.handle.url);
          this.deps.logger.info(
            { roomId, tookMs: Date.now() - session.startedAtMs },
            "Livestream HLS playlist is up",
          );
        },
        onFailed: (reason) => this.fail(roomId, entry, session, reason),
      });
      session.handle = handle;
      this.deps.logger.info(
        { roomId, hlsViewers: entry.viewers.size, hasSound: inputs.audioProducerId !== null },
        "Livestream packager starting",
      );
      await handle.packager.start();
    } catch (err) {
      reactError(err, { roomId }, "Livestream packager start failed", {
        level: "error",
        logger: this.deps.logger,
      });
      this.fail(roomId, entry, session, "start failed");
    }
  }

  private fail(roomId: string, entry: RoomEntry, session: Session, reason: string): void {
    if (session.ending) return;
    if (Date.now() - session.startedAtMs > HEALTHY_RUN_MS) entry.failures = 0;
    const retryInMs = Math.min(RETRY_BASE_MS * 2 ** entry.failures, RETRY_MAX_MS);
    entry.failures++;
    entry.retryAtMs = Date.now() + retryInMs;
    this.deps.logger.warn({ roomId, reason, retryInMs }, "Livestream packager failed");
    this.endSession(roomId, entry);
    this.enqueue(roomId, () => this.settle(roomId, entry));
  }

  private enqueue(roomId: string, op: () => Promise<void>): void {
    const next = (this.chains.get(roomId) ?? Promise.resolve()).then(op).catch((err) =>
      reactError(err, { roomId }, "Livestream HLS operation failed", {
        level: "error",
        logger: this.deps.logger,
      }),
    );
    this.chains.set(roomId, next);
    void next.finally(() => {
      if (this.chains.get(roomId) === next) this.chains.delete(roomId);
    });
  }
}

function sameInputs(a: HostInputs, b: HostInputs | null): boolean {
  return a.videoProducerId === b?.videoProducerId && a.audioProducerId === b.audioProducerId;
}
