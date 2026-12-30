/**
 * Attachment constants (ALY-42 D-14, D-19, D-126). The D-19 numbers in `KB_ATTACHMENT_LIMITS` (`perPage`,
 * `uploadsPerMinute`, `readsPerMinute`, `signBatchesPerMinute`) are
 * only the DEFAULTS: the effective values come from `limits/kb-limits-config.ts` (`KbLimitsConfig`,
 * environment variables `KB_LIMIT_*` and `KB_RATE_*` documented there) and the rates are enforced by the
 * shared `KbRateLimiter`. The bucket is the one deployment setting here.
 *
 * Config key: environment variable `KB_ATTACHMENTS_BUCKET`, read through the global `ConfigService`
 * (default `kb-attachments`). The bucket must exist and is provisioned by operations, never by the
 * application.
 *
 * The bucket MUST be created PRIVATE (public = false) with
 * `file_size_limit` = 25 MiB (26214400) and `allowed_mime_types` = image/png, image/jpeg, image/webp,
 * image/gif, application/pdf, text/plain, text/csv. The server verifies every object it reads; the bucket
 * limits bound the upload itself.
 *
 * Check of a new bucket: upload and complete one PNG and
 * one PDF through the API, then `HEAD` the signed URL returned by `GET /api/kb/attachments/:id/url`:
 * expect `content-type: image/png` (resp. `application/pdf`, written by the server from the verified
 * bytes), `content-disposition: attachment; filename...` for the PDF and none for the PNG, and the
 * storage's `x-content-type-options: nosniff` and sandbox `content-security-policy`. A deviation means
 * the bucket is configured differently.
 */
export const KB_ATTACHMENTS_BUCKET_ENV = "KB_ATTACHMENTS_BUCKET";
export const KB_ATTACHMENTS_BUCKET_DEFAULT = "kb-attachments";

const MIB = 1024 * 1024;

/**
 * Longest life of a Supabase signed upload token. A staging object can appear until then even after
 * the server deleted it, so a pending row (a tombstone after a discard) keeps counting and is only
 * removed once it is older than this.
 */
export const KB_STAGING_TOKEN_MAX_LIFETIME_MS = 2 * 60 * 60 * 1000;

/** Allowlist: verified type -> its size cap (D-14). Anything else is rejected before a token is issued. */
export const KB_ATTACHMENT_TYPES = {
  "image/png": { maxBytes: 10 * MIB, image: true, text: false },
  "image/jpeg": { maxBytes: 10 * MIB, image: true, text: false },
  "image/webp": { maxBytes: 10 * MIB, image: true, text: false },
  "image/gif": { maxBytes: 10 * MIB, image: true, text: false },
  "application/pdf": { maxBytes: 25 * MIB, image: false, text: false },
  "text/plain": { maxBytes: 25 * MIB, image: false, text: true },
  "text/csv": { maxBytes: 25 * MIB, image: false, text: true },
} as const;

export type KbAttachmentMime = keyof typeof KB_ATTACHMENT_TYPES;

export function isAllowedAttachmentMime(value: unknown): value is KbAttachmentMime {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(KB_ATTACHMENT_TYPES, value);
}

export const KB_ATTACHMENT_LIMITS = {
  /** D-19: attachments (pending and ready) of one page. */
  perPage: 50,
  /** D-19: upload-url calls per user per minute (default; enforced per instance by the shared `KbRateLimiter`). */
  uploadsPerMinute: 30,
  /** Completes in flight on one instance across all users (each holds up to 25 MiB in memory; 429, never queued). */
  completesInFlightInstance: 3,
  /** Lifetime of the single-use staging token; the client completes within this time. */
  tokenTtlSeconds: 15 * 60,
  /** Signed read URL used by the server to read a staged object (never returned to a client). */
  stagingReadTtlSeconds: 60,
  /** Image dimension caps (decompression bomb guard): each side and total pixels. */
  maxImageSide: 10_000,
  maxImagePixels: 50_000_000,
  /** Pending bytes one user may hold at a time (rows created within the token lifetime, tombstones included). */
  pendingBytesPerCreator: 100 * MIB,
  /** Stale pending rows of the page removed per reserve call (self-cleaning without the sweeper). */
  staleCleanupPerReserve: 20,
  /** Completes in flight for ONE tenant on one instance. */
  completesInFlightTenant: 2,
  /** AC-32: lifetime of a signed read URL handed to a client. */
  downloadTtlSeconds: 60,
  /** AC-55: attachment ids of one batched signing call. */
  signBatchMax: 50,
  /** Signed-URL calls (single and batched) of one user per minute, per instance (default), enforced by the shared `KbRateLimiter`. */
  readsPerMinute: 300,
  /** Batched signing calls of one user per minute, per instance. */
  signBatchesPerMinute: 60,
  /** Download and sign calls of one user in flight on one instance (each is one indexed read plus local signing). */
  readsInFlightPerUser: 8,
  /** Characters kept of a sanitized filename. */
  filenameMax: 120,
  /** Head of the object scanned for markup (SVG, HTML, script). */
  markupScanBytes: 2048,
  /** Head handed to the image parser: a JPEG must carry its SOF marker in the first 256 KiB (large EXIF/ICC fits), every type in the first MiB. */
  jpegParseBytes: 256 * 1024,
  imageParseBytes: 1024 * 1024,
} as const;

export function parseBucketName(raw: unknown): string {
  if (typeof raw !== "string") return KB_ATTACHMENTS_BUCKET_DEFAULT;
  const value = raw.trim();
  return /^[a-z0-9][a-z0-9._-]{2,62}$/.test(value) ? value : KB_ATTACHMENTS_BUCKET_DEFAULT;
}
