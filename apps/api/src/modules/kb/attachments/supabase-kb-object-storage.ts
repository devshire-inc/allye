import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { KB_ATTACHMENTS_BUCKET_ENV, parseBucketName } from "./attachment-config.js";
import { KbBoundedRead, KbObjectStorage, KbSignedReadOptions, KbSignedUpload, KbStorageObjectMissing } from "./kb-object-storage.js";

const READ_URL_TTL_SECONDS = 60;
const READ_TIMEOUT_MS = 20_000;

/** The storage failed for a reason that is not "the object is missing" (answered as an unavailable dependency). */
export class KbStorageUnavailable extends Error {
  constructor() {
    super("attachment storage unavailable");
    this.name = "KbStorageUnavailable";
  }
}

/**
 * Supabase adapter of `KbObjectStorage`. Like `src/modules/storage` (which is NOT imported: D-10) it
 * builds a service-role client from `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` through the
 * global `ConfigService`; the client is created on first use, so the application boots without it.
 * Error details of the storage API are never propagated (they can carry keys and URLs).
 */
@Injectable()
export class SupabaseKbObjectStorage extends KbObjectStorage {
  private client: SupabaseClient | null = null;

  constructor(private readonly config: ConfigService) {
    super();
  }

  private bucketName(): string {
    return parseBucketName(this.config.get<string>(KB_ATTACHMENTS_BUCKET_ENV));
  }

  private bucket() {
    if (!this.client) {
      const url = this.config.get<string>("SUPABASE_URL");
      const key = this.config.get<string>("SUPABASE_SERVICE_ROLE_KEY");
      if (!url || !key) throw new KbStorageUnavailable();
      this.client = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
    }
    return this.client.storage.from(this.bucketName());
  }

  protected async doCreateStagingUpload(key: string): Promise<KbSignedUpload> {
    const { data, error } = await this.bucket().createSignedUploadUrl(key, { upsert: false });
    if (error || !data?.signedUrl || !data.token) throw new KbStorageUnavailable();
    return { url: data.signedUrl, token: data.token };
  }

  protected async doReadBounded(key: string, maxBytes: number): Promise<KbBoundedRead | null> {
    const { data, error } = await this.bucket().createSignedUrl(key, READ_URL_TTL_SECONDS);
    if (error || !data?.signedUrl) {
      if (isMissing(error)) return null;
      throw new KbStorageUnavailable();
    }
    const limit = maxBytes + 1; // one probe byte tells that the object is larger than declared
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
    try {
      const response = await fetch(data.signedUrl, {
        headers: { Range: `bytes=0-${limit - 1}` },
        redirect: "error",
        signal: controller.signal,
      });
      if (response.status === 404 || response.status === 400) return null;
      // A zero-byte object cannot satisfy `Range: bytes=0-N`: 416 is an empty read, not an outage.
      if (response.status === 416) return { bytes: new Uint8Array(0), truncated: false };
      if (!response.ok && response.status !== 206) throw new KbStorageUnavailable();
      if (!response.body) return { bytes: new Uint8Array(0), truncated: false };
      // One preallocated buffer of at most max + 1 bytes: chunks are copied in and dropped.
      const buffer = new Uint8Array(limit);
      let total = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const room = limit - total;
        if (value.length >= room) {
          buffer.set(value.subarray(0, room), total);
          total += room;
          await reader.cancel();
          break;
        }
        buffer.set(value, total);
        total += value.length;
      }
      return total > maxBytes ? { bytes: buffer.subarray(0, maxBytes), truncated: true } : { bytes: buffer.subarray(0, total), truncated: false };
    } catch (error) {
      if (error instanceof KbStorageUnavailable) throw error;
      throw new KbStorageUnavailable();
    } finally {
      clearTimeout(timer);
    }
  }

  protected async doPutVerified(
    key: string,
    bytes: Uint8Array,
    options: { contentType: string; cacheControl: string },
  ): Promise<void> {
    // `cacheControl` is the max-age in seconds (storage-js writes `max-age=<value>`).
    const { error } = await this.bucket().upload(key, bytes, {
      contentType: options.contentType,
      cacheControl: options.cacheControl,
      upsert: false,
    });
    if (error) throw new KbStorageUnavailable();
  }

  protected async doCopy(from: string, to: string): Promise<void> {
    const { error } = await this.bucket().copy(from, to);
    if (error) {
      if (isMissing(error)) throw new KbStorageObjectMissing();
      throw new KbStorageUnavailable();
    }
  }

  protected async doContentTypeOf(key: string): Promise<string | null> {
    const { data, error } = await this.bucket().info(key);
    if (error) {
      if (isMissing(error)) return null;
      throw new KbStorageUnavailable();
    }
    const type = (data as { contentType?: unknown } | null)?.contentType;
    return typeof type === "string" ? type : null;
  }

  protected async doRemove(keys: readonly string[]): Promise<void> {
    const { error } = await this.bucket().remove([...keys]);
    if (error) throw new KbStorageUnavailable();
  }

  protected async doCreateSignedReadUrl(key: string, ttlSeconds: number, options: KbSignedReadOptions): Promise<string> {
    const ttl = Math.max(1, Math.min(60, Math.floor(ttlSeconds)));
    // `download` makes the storage answer with `Content-Disposition: attachment` under that name.
    const { data, error } =
      options.downloadAs !== undefined
        ? await this.bucket().createSignedUrl(key, ttl, { download: options.downloadAs })
        : await this.bucket().createSignedUrl(key, ttl);
    if (error || !data?.signedUrl) throw new KbStorageUnavailable();
    return data.signedUrl;
  }
}

function isMissing(error: unknown): boolean {
  const e = error as { statusCode?: unknown; status?: unknown; message?: unknown } | null;
  if (!e) return false;
  return e.statusCode === "404" || e.statusCode === 404 || e.status === 404 || /not.?found/i.test(String(e.message ?? ""));
}
