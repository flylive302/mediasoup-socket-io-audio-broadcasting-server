import type { S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it, vi } from "vitest";
import { R2HlsUploader } from "@src/domains/broadcast/hls-uploader.js";

const logger = { debug() {}, info() {}, warn: vi.fn(), error() {} } as unknown as import("pino").Logger;
const cfg = { endpoint: "https://r2.test", accessKeyId: "k", secretAccessKey: "s", bucket: "b" };

/** An S3 that lists `pages` and accepts every other call, unless `answer` says otherwise. */
function store(pages: string[][] = [], answer?: (command: string) => unknown) {
  const calls: { command: string; input: Record<string, unknown>; options: unknown }[] = [];
  const send = vi.fn(async (command: { constructor: { name: string }; input: Record<string, unknown> }, options?: unknown) => {
    const { name } = command.constructor;
    calls.push({ command: name, input: command.input, options });
    const given = answer?.(name);
    if (given !== undefined) return given;
    if (name !== "ListObjectsV2Command") return {};
    const page = Number(command.input.ContinuationToken ?? 0);
    return {
      Contents: (pages[page] ?? []).map((Key) => ({ Key })),
      IsTruncated: page + 1 < pages.length,
      NextContinuationToken: String(page + 1),
    };
  });
  return { calls, client: { send } as unknown as S3Client };
}

describe("R2HlsUploader as an object store", () => {
  it("put says whether the file landed, and never rejects", async () => {
    const ok = store();
    await expect(new R2HlsUploader(cfg, logger, ok.client).put("live/7/x", "480p/live.m3u8", Buffer.from(""))).resolves.toBe(true);
    expect(ok.calls[0]!.input).toMatchObject({
      Key: "live/7/x/480p/live.m3u8",
      CacheControl: "public, max-age=1",
    });

    const down = store([], () => Promise.reject(new Error("down")));
    await expect(new R2HlsUploader(cfg, logger, down.client).put("p", "f.m4s", Buffer.from(""))).resolves.toBe(false);
  });

  it("removePrefix deletes every page", async () => {
    const { client, calls } = store([["p/1", "p/2"], ["p/3"]]);
    await new R2HlsUploader(cfg, logger, client).removePrefix("p");

    const deleted = calls
      .filter((c) => c.command === "DeleteObjectsCommand")
      .flatMap((c) => (c.input.Delete as { Objects: { Key: string }[] }).Objects.map((o) => o.Key));
    expect(deleted).toEqual(["p/1", "p/2", "p/3"]);
    expect(calls[0]!.input).toMatchObject({ Prefix: "p/" });
  });

  it("a delete that S3 answers with errors inside is logged, not taken for done", async () => {
    vi.mocked(logger.warn).mockClear();
    const { client } = store([], () => ({ Errors: [{ Key: "p/1", Code: "InternalError" }] }));
    await new R2HlsUploader(cfg, logger, client).removeFiles("p", ["1"]);

    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("a request time limit is set only when asked for", async () => {
    const audio = store();
    await new R2HlsUploader(cfg, logger, audio.client).upload("r", "f.m4s", Buffer.from(""));
    expect(audio.calls[0]!.options).toBeUndefined();

    const video = store();
    await new R2HlsUploader({ ...cfg, requestTimeoutMs: 50 }, logger, video.client).put("r", "f.m4s", Buffer.from(""));
    expect(video.calls[0]!.options).toEqual({ abortSignal: expect.any(AbortSignal) });
  });
});
