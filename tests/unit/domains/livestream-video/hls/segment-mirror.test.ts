import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HlsObjectStore } from "@src/domains/broadcast/hls-uploader.js";
import { SegmentMirror } from "@src/domains/livestream-video/hls/segment-mirror.js";
import { VARIANTS } from "@src/domains/livestream-video/hls/video-hls-pipeline.js";

const PREFIX = "live/7/run";

class MemoryStore implements HlsObjectStore {
  readonly files = new Map<string, string>();
  readonly log: string[] = [];
  /** Names whose upload fails while listed. */
  readonly broken = new Set<string>();

  async put(prefix: string, name: string, body: Buffer): Promise<boolean> {
    if (this.broken.has(name)) return false;
    this.files.set(`${prefix}/${name}`, body.toString());
    this.log.push(name);
    return true;
  }
  async removeFiles(prefix: string, names: string[]): Promise<void> {
    for (const name of names) this.files.delete(`${prefix}/${name}`);
  }
  async removePrefix(prefix: string): Promise<void> {
    this.log.push("remove prefix");
    for (const key of this.files.keys()) if (key.startsWith(`${prefix}/`)) this.files.delete(key);
  }
}

let dir: string;
let store: MemoryStore;
let stopping: boolean;
let mirror: SegmentMirror;

const seg = (n: number) => `seg-${String(n).padStart(5, "0")}.m4s`;

/** ffmpeg wrote segments `from`..`to` of every variant, all listed. */
async function write(from: number, to: number, variants: readonly string[] = VARIANTS) {
  for (const name of variants) {
    await mkdir(join(dir, name), { recursive: true });
    await writeFile(join(dir, name, "init.mp4"), "init");
    const names = Array.from({ length: to - from + 1 }, (_, i) => seg(from + i));
    for (const n of names) await writeFile(join(dir, name, n), n);
    await writeFile(
      join(dir, name, "live.m3u8"),
      `#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n${names.map((n) => `#EXTINF:1,\n${n}`).join("\n")}\n`,
    );
  }
  await writeFile(join(dir, "master.m3u8"), "master");
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "segment-mirror-"));
  store = new MemoryStore();
  stopping = false;
  mirror = new SegmentMirror(PREFIX, dir, store, () => stopping);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("SegmentMirror", () => {
  it("a playlist goes up after everything it names, the master last of all", async () => {
    await write(0, 2);
    await mirror.pass();

    for (const name of VARIANTS) {
      const list = store.log.indexOf(`${name}/live.m3u8`);
      for (const child of ["init.mp4", seg(0), seg(1), seg(2)]) {
        const at = store.log.indexOf(`${name}/${child}`);
        expect(at).toBeGreaterThanOrEqual(0);
        expect(at).toBeLessThan(list);
      }
    }
    expect(store.log.at(-1)).toBe("master.m3u8");
    expect(mirror.isLive).toBe(true);
  });

  it("is not live while a variant is short of segments or its upload fails", async () => {
    await write(0, 1);
    await mirror.pass();
    expect(mirror.isLive).toBe(false);

    await write(0, 3);
    store.broken.add(`480p/${seg(3)}`);
    await mirror.pass();
    expect(store.files.get(`${PREFIX}/480p/live.m3u8`)).not.toContain(seg(3));

    store.broken.clear();
    await mirror.pass();
    expect(store.files.get(`${PREFIX}/480p/live.m3u8`)).toContain(seg(3));
    expect(mirror.isLive).toBe(true);
  });

  it("a master that failed to upload is not live, and is tried again", async () => {
    await write(0, 2);
    store.broken.add("master.m3u8");
    await mirror.pass();
    expect(mirror.isLive).toBe(false);
    store.broken.clear();
    await mirror.pass();
    expect(mirror.isLive).toBe(true);
  });

  it("sound that runs on does not hide a picture that stopped", async () => {
    await write(0, 2);
    await mirror.pass();
    await new Promise((r) => setTimeout(r, 30));
    await write(1, 3, ["audio"]);
    await mirror.pass();

    expect(mirror.idleMs(Date.now())).toBeGreaterThanOrEqual(29);
  });

  it("keeps a bounded number of old segments, and always those in the list", async () => {
    let kept: string[] = [];
    // Long enough for two clean-ups of 20: with only one, 55 would be left.
    for (let n = 0; n < 75; n++) {
      const oldestListed = Math.max(0, n - 5);
      await write(oldestListed, n);
      await mirror.pass();

      kept = [...store.files.keys()].filter((k) => k.includes("/480p/seg-"));
      expect(kept.length).toBeLessThan(50);
      for (let i = oldestListed; i <= n; i++) expect(kept).toContain(`${PREFIX}/480p/${seg(i)}`);
    }
    expect(kept.length).toBeGreaterThanOrEqual(30);
  });

  it("the end: an ENDLIST for each variant, then nothing is left", async () => {
    await write(0, 2);
    await mirror.pass();
    store.log.length = 0;
    const seen: string[] = [];
    const put = store.put.bind(store);
    store.put = async (prefix, name, body) => {
      seen.push(body.toString());
      return put(prefix, name, body);
    };

    await mirror.end();

    expect(store.log.slice(0, 3).sort()).toEqual(VARIANTS.map((v) => `${v}/live.m3u8`).sort());
    expect(seen.every((body) => body.includes("#EXT-X-ENDLIST"))).toBe(true);
    expect(store.log.at(-1)).toBe("remove prefix");
    expect(store.files.size).toBe(0);
  });

  it("a stop in the middle of a pass uploads no playlist any more", async () => {
    await write(0, 2);
    const put = store.put.bind(store);
    store.put = async (prefix, name, body) => {
      stopping = true;
      return put(prefix, name, body);
    };
    await mirror.pass();

    expect(store.log.some((name) => name.endsWith(".m3u8"))).toBe(false);
  });
});
