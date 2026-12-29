import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { HlsObjectStore } from "@src/domains/broadcast/hls-uploader.js";
import { HLS_FILES, parsePlaylistRefs } from "@src/domains/broadcast/hls-pipeline.js";
import { buildEndedPlaylist, VARIANTS } from "./video-hls-pipeline.js";

/**
 * Segments a variant must have before the stream is announced: hls.js starts this many
 * behind the end, and would wait for them anyway.
 */
export const SEGMENTS_BEFORE_LIVE = 3;

/** Old segments kept on R2 for a player that fell behind. */
const KEPT_SEGMENTS = 30;
const DELETE_BATCH = 20;

interface VariantState {
  playlist: string | null;
  onStore: Set<string>;
  /** Oldest first. */
  segments: string[];
  movedAtMs: number;
}

/**
 * Copies what ffmpeg writes to the object store, so that a playlist never names a file that is
 * not there yet. A failed upload is tried again on the next pass.
 */
export class SegmentMirror {
  private readonly variants = new Map<string, VariantState>(
    VARIANTS.map((name) => [
      name,
      { playlist: null, onStore: new Set(), segments: [], movedAtMs: Date.now() },
    ]),
  );
  private masterUp = false;

  constructor(
    private readonly prefix: string,
    private readonly workDir: string,
    private readonly store: HlsObjectStore,
    private readonly isStopping: () => boolean,
  ) {}

  /** The master playlist is up, so a player can start. */
  get isLive(): boolean {
    return this.masterUp;
  }

  /** How long the slowest variant has had nothing new. A lost picture stops only the picture's. */
  idleMs(nowMs: number): number {
    return nowMs - Math.min(...[...this.variants.values()].map(({ movedAtMs }) => movedAtMs));
  }

  async pass(): Promise<void> {
    await Promise.all([...this.variants].map(([name, state]) => this.mirrorVariant(name, state)));
    if (!this.masterUp) await this.mirrorMaster();
  }

  /** The end of the stream: a list that says so first, then nothing at all. */
  async end(): Promise<void> {
    const ended = Buffer.from(buildEndedPlaylist(), "utf8");
    await Promise.all(
      [...this.variants]
        .filter(([, state]) => state.playlist !== null)
        .map(([name]) => this.store.put(this.prefix, `${name}/${HLS_FILES.media}`, ended)),
    );
    await this.store.removePrefix(this.prefix);
  }

  private async mirrorVariant(name: string, state: VariantState): Promise<void> {
    const playlist = await readFile(join(this.workDir, name, HLS_FILES.media), "utf8").catch(
      () => null,
    );
    if (playlist === null || playlist === state.playlist) return;

    const refs = parsePlaylistRefs(playlist);
    const uploaded = await Promise.all(
      refs
        .filter((ref) => !state.onStore.has(ref))
        .map((ref) => this.uploadChild(name, ref, state)),
    );
    if (uploaded.includes(false) || this.isStopping()) return;
    const listed = await this.store.put(
      this.prefix,
      `${name}/${HLS_FILES.media}`,
      Buffer.from(playlist, "utf8"),
    );
    if (!listed) return;
    state.playlist = playlist;
    state.movedAtMs = Date.now();
    await this.dropOldSegments(name, state);
  }

  private async uploadChild(name: string, ref: string, state: VariantState): Promise<boolean> {
    if (this.isStopping()) return false;
    const body = await readFile(join(this.workDir, name, ref)).catch(() => null);
    if (!body || !(await this.store.put(this.prefix, `${name}/${ref}`, body))) return false;
    state.onStore.add(ref);
    if (ref !== HLS_FILES.init) state.segments.push(ref);
    return true;
  }

  private async mirrorMaster(): Promise<void> {
    const ready = [...this.variants.values()].every(
      ({ playlist, segments }) => playlist !== null && segments.length >= SEGMENTS_BEFORE_LIVE,
    );
    if (!ready || this.isStopping()) return;
    const master = await readFile(join(this.workDir, HLS_FILES.master)).catch(() => null);
    if (master) this.masterUp = await this.store.put(this.prefix, HLS_FILES.master, master);
  }

  /** Bounds the prefix, so a long live can still be deleted within the time of a release. */
  private async dropOldSegments(name: string, state: VariantState): Promise<void> {
    if (state.segments.length < KEPT_SEGMENTS + DELETE_BATCH) return;
    const old = state.segments.splice(0, DELETE_BATCH);
    for (const ref of old) state.onStore.delete(ref);
    await this.store.removeFiles(this.prefix, old.map((ref) => `${name}/${ref}`));
  }
}
