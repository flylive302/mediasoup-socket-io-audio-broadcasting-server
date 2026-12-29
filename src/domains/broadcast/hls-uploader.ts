/**
 * HlsUploader — pushes FFmpeg's local HLS artifacts to R2 (REACT).
 *
 * The FFmpeg muxer writes manifests + fMP4 segments to a local work dir; this
 * uploader mirrors each changed file to the R2 bucket under `<roomId>/<file>`,
 * stamping the Content-Type + Cache-Control the CDN relies on (manifests
 * near-realtime, segments immutable — see `hlsObjectHeaders`). Cloudflare serves
 * the objects to Listeners. Upload failure is logged, never thrown — a dropped
 * segment is a momentary gap, not a crash.
 */
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import type { Logger } from "pino";
import { hlsObjectHeaders } from "./hls-pipeline.js";
import { metrics } from "@src/infrastructure/metrics.js";

export interface HlsUploader {
  /** Mirror one local HLS artifact to `<roomId>/<fileName>` in the bucket. */
  upload(roomId: string, fileName: string, body: Buffer): Promise<void>;
  /** Best-effort: delete all objects under `<roomId>/` (publish stop / cleanup). */
  removeRoom(roomId: string): Promise<void>;
}

/** Objects under any key prefix, for a publisher that must know whether an upload landed. */
export interface HlsObjectStore {
  /** False = the upload failed (already logged). Never rejects. */
  put(prefix: string, fileName: string, body: Buffer): Promise<boolean>;
  /** Best-effort: delete these files under the prefix. Never rejects. */
  removeFiles(prefix: string, fileNames: string[]): Promise<void>;
  /** Best-effort: delete every object under `<prefix>/`. Never rejects. */
  removePrefix(prefix: string): Promise<void>;
}

/** S3's own limit for one list page and one delete call. */
const MAX_KEYS_PER_CALL = 1000;

export interface R2UploaderConfig {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  /** Unset = no limit, the SDK's own default. */
  requestTimeoutMs?: number;
}

export class R2HlsUploader implements HlsUploader, HlsObjectStore {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(
    private readonly cfg: R2UploaderConfig,
    private readonly logger: Logger,
    client?: S3Client,
  ) {
    this.bucket = cfg.bucket;
    this.client =
      client ??
      new S3Client({
        // R2 is single-region from the SDK's view.
        region: "auto",
        endpoint: cfg.endpoint,
        credentials: {
          accessKeyId: cfg.accessKeyId,
          secretAccessKey: cfg.secretAccessKey,
        },
      });
  }

  async upload(roomId: string, fileName: string, body: Buffer): Promise<void> {
    await this.put(roomId, fileName, body);
  }

  async put(prefix: string, fileName: string, body: Buffer): Promise<boolean> {
    const { contentType, cacheControl } = hlsObjectHeaders(fileName);
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: `${prefix}/${fileName}`,
          Body: body,
          ContentType: contentType,
          CacheControl: cacheControl,
        }),
        ...this.limit(),
      );
      return true;
    } catch (err) {
      metrics.hlsUploaderFailures.inc({ operation: "object_upload" });
      // REACT: a lost segment is a brief gap; never surface to the pipeline.
      this.logger.warn(
        { err, roomId: prefix, fileName },
        "HlsUploader: object upload failed (Listeners may see a brief gap)",
      );
      return false;
    }
  }

  async removeFiles(prefix: string, fileNames: string[]): Promise<void> {
    try {
      await this.deleteKeys(fileNames.map((name) => `${prefix}/${name}`));
    } catch (err) {
      metrics.hlsUploaderFailures.inc({ operation: "room_cleanup" });
      this.logger.warn({ err, prefix }, "HlsUploader: deleting old files failed");
    }
  }

  async removePrefix(prefix: string): Promise<void> {
    try {
      let token: string | undefined;
      do {
        const listed = await this.client.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: `${prefix}/`,
            ...(token !== undefined && { ContinuationToken: token }),
          }),
          ...this.limit(),
        );
        await this.deleteKeys((listed.Contents ?? []).flatMap(({ Key }) => (Key ? [Key] : [])));
        token = listed.IsTruncated ? listed.NextContinuationToken : undefined;
      } while (token !== undefined);
    } catch (err) {
      metrics.hlsUploaderFailures.inc({ operation: "room_cleanup" });
      this.logger.warn({ err, prefix }, "HlsUploader: prefix cleanup failed");
    }
  }

  async removeRoom(roomId: string): Promise<void> {
    try {
      const listed = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: `${roomId}/` }),
      );
      const objects = (listed.Contents ?? [])
        .map((o) => o.Key)
        .filter((k): k is string => Boolean(k));
      if (objects.length === 0) return;

      await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: objects.map((Key) => ({ Key })) },
        }),
      );
    } catch (err) {
      metrics.hlsUploaderFailures.inc({ operation: "room_cleanup" });
      // The R2 lifecycle rule (1-day expiry) is the backstop if this fails.
      this.logger.warn({ err, roomId }, "HlsUploader: room cleanup failed");
    }
  }

  private limit(): [] | [{ abortSignal: AbortSignal }] {
    const ms = this.cfg.requestTimeoutMs;
    return ms === undefined ? [] : [{ abortSignal: AbortSignal.timeout(ms) }];
  }

  /** A bulk delete answers 200 even when single keys failed; those are in `Errors`. */
  private async deleteKeys(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += MAX_KEYS_PER_CALL) {
      const result = await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: keys.slice(i, i + MAX_KEYS_PER_CALL).map((Key) => ({ Key })) },
        }),
        ...this.limit(),
      );
      const failed = result.Errors ?? [];
      if (failed.length > 0) {
        throw new Error(`${failed.length} object(s) not deleted, first: ${failed[0]?.Code}`);
      }
    }
  }
}
