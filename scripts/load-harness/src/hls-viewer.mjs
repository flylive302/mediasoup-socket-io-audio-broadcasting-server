// A player-less HLS client: it downloads what a player on the top variant would
// and discards it. Cumulative figures go straight into the shared `counters`.

import { setTimeout as sleep } from 'node:timers/promises';

export const HLS_STALL_MS = 6000;
const POLL_MS = 1000;
const FETCH_TIMEOUT_MS = 5000;
const REMEMBERED_SEGMENTS = 100;

/** Master or media playlist text → its refs, unresolved (URIs as written). */
export function parsePlaylist(m3u8) {
  const out = { variants: [], segments: [], ended: false };
  let isVariant = false;
  let mapUri = null;
  let duration = null;
  let programDateTime = null;
  for (const raw of m3u8.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const value = line.slice(line.indexOf(':') + 1);
    if (line.startsWith('#EXT-X-STREAM-INF:')) isVariant = true;
    else if (line.startsWith('#EXT-X-MAP:')) mapUri = line.match(/URI="([^"]+)"/)?.[1] ?? null;
    else if (line.startsWith('#EXTINF:')) duration = Number.parseFloat(value);
    else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      // ffmpeg writes the offset as +0000, which is not the ISO form Date.parse guarantees.
      programDateTime = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
    } else if (line === '#EXT-X-ENDLIST') out.ended = true;
    else if (!line.startsWith('#')) {
      if (isVariant) out.variants.push(line);
      else if (duration !== null) out.segments.push({ uri: line, duration, programDateTime, mapUri });
      isVariant = false;
      duration = null;
      programDateTime = null;
    }
  }
  return out;
}

export class HlsViewer {
  constructor(counters, log) {
    this.counters = counters;
    this.log = log;
    // Taken at the join ack, so "first segment" includes waiting for the packager.
    this.createdAt = performance.now();
    this.url = null;
    this.session = null;
    this.lastSegmentAt = null;
    this.stallCounted = false;
    this.liveDelayMs = null;
  }

  start(url) {
    if (this.session && this.url === url) return;
    this.stop();
    this.url = url;
    this.session = new AbortController();
    void this.#run(url, this.session);
  }

  stop() {
    this.session?.abort();
    this.session = null;
  }

  // The stall clock runs from the last new segment across stop/start, so a
  // playlist that stops under a watching Viewer counts. True while stalled.
  checkStall() {
    if (this.lastSegmentAt === null || performance.now() - this.lastSegmentAt <= HLS_STALL_MS) return false;
    if (!this.stallCounted) this.counters.hlsStalls += 1;
    this.stallCounted = true;
    return true;
  }

  async #run(url, session) {
    const { signal } = session;
    const seenSegments = new Set();
    const seenInits = new Set();
    let mediaUrl = null;
    while (!signal.aborted) {
      const tickStarted = performance.now();
      try {
        if (!mediaUrl) {
          const master = parsePlaylist(await (await this.#get(url, signal)).text());
          if (!master.variants.length) throw new Error('master playlist lists no variant');
          mediaUrl = new URL(master.variants[0], url).href;
        }
        const media = parsePlaylist(await (await this.#get(mediaUrl, signal)).text());
        this.#sampleLiveDelay(media.segments.at(-1));
        for (const segment of media.segments) {
          const segmentUrl = new URL(segment.uri, mediaUrl).href;
          if (seenSegments.has(segmentUrl)) continue;
          seenSegments.add(segmentUrl);
          if (seenSegments.size > REMEMBERED_SEGMENTS) seenSegments.delete(seenSegments.values().next().value);
          const initUrl = segment.mapUri ? new URL(segment.mapUri, mediaUrl).href : null;
          if (initUrl && !seenInits.has(initUrl) && (await this.#download(initUrl, signal))) seenInits.add(initUrl);
          if (await this.#download(segmentUrl, signal)) this.#segmentArrived();
        }
        if (media.ended) break;
      } catch (e) {
        if (signal.aborted) return;
        this.counters.hlsFailedFetches += 1;
        if (e.status === 404) {
          this.log?.(`hls playlist 404, stopped: ${mediaUrl ?? url}`);
          break;
        }
      }
      await sleep(Math.max(0, POLL_MS - (performance.now() - tickStarted)), undefined, { signal }).catch(() => {});
    }
    // Lets a later event with the same URL start it again.
    if (this.session === session) this.session = null;
  }

  async #get(url, signal) {
    const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]) });
    if (!res.ok) {
      await res.body?.cancel();
      throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    }
    return res;
  }

  // A failed init or segment is counted and skipped; only a playlist 404 stops the client.
  async #download(url, signal) {
    try {
      const res = await this.#get(url, signal);
      for await (const chunk of res.body) this.counters.hlsBytes += chunk.byteLength;
      return true;
    } catch {
      if (!signal.aborted) this.counters.hlsFailedFetches += 1;
      return false;
    }
  }

  #segmentArrived() {
    this.checkStall();
    if (this.lastSegmentAt === null) this.counters.hlsFirstSegmentMs.push(performance.now() - this.createdAt);
    this.lastSegmentAt = performance.now();
    this.stallCounted = false;
    this.counters.hlsSegments += 1;
  }

  #sampleLiveDelay(newest) {
    if (!newest || !Number.isFinite(newest.programDateTime)) return;
    this.liveDelayMs = Date.now() - (newest.programDateTime + newest.duration * 1000);
    this.counters.hlsLiveDelaySumMs += this.liveDelayMs;
    this.counters.hlsLiveDelaySamples += 1;
  }
}
