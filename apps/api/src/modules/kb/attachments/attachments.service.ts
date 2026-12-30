import { randomUUID } from "node:crypto";
import { Injectable, ServiceUnavailableException, Optional } from "@nestjs/common";
import { LoggerService } from "../../../common/logging/logger.service.js";
import type { KbAttachment, KbAttachmentDeleteResult, KbUploadUrl } from "../kb.contract.js";
import { kbForbidden, kbInvalidContent, kbLimitExceeded, kbNotFound } from "../kb.errors.js";
import { callerSlotKey, KbInFlightCounter, KB_ATTACHMENT_OPS_IN_FLIGHT_PER_USER } from "../limits/kb-in-flight.js";
import { KB_LIMIT_NAMES, KB_LIMITS } from "../limits/kb-limits.js";
import { KbLimitsConfig } from "../limits/kb-limits-config.js";
import type { KbEffectiveLimits } from "../limits/kb-limits-config.js";
import { KbRateLimiter } from "../limits/kb-rate-limiter.js";
import { KbPageResolver } from "../pages/kb-page-resolver.js";
import { isLockTimeout, isTransactionExpired, spaceWriteContention } from "../pages/tx-retry.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";
import {
  isAllowedAttachmentMime,
  KB_ATTACHMENT_LIMITS,
  KB_STAGING_TOKEN_MAX_LIFETIME_MS,
  KB_ATTACHMENT_TYPES,
  KbAttachmentMime,
} from "./attachment-config.js";
import { KbAttachmentQuota } from "./attachment-quota.js";
import { verifyAttachment } from "./attachment-verifier.js";
import { KbAttachmentRecord, KbAttachmentsRepository } from "./attachments.repository.js";
import { sanitizeFilename } from "./filename.js";
import { KbObjectStorage, kbObjectKey, KbStorageScope } from "./kb-object-storage.js";
import { sha256Hex as digest } from "./attachment-verifier.js";

export const KB_ATTACHMENT_LIMIT_NAMES = {
  perPage: "attachments_per_page",
  size: "attachment_size",
  uploadsPerMinute: "uploads_per_minute",
  completesInFlight: "attachment_completes_in_flight",
  pendingBytes: "pending_attachment_bytes",
} as const;

/** `max-age` of a ready object, in seconds (private data, short browser cache). */
const READY_CACHE_CONTROL_SECONDS = "60";

const TOKEN_LIFETIME_SECONDS = KB_STAGING_TOKEN_MAX_LIFETIME_MS / 1000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILENAME_INPUT_MAX = 1024;

interface Caller {
  tenantId: string;
  userId: string;
}

/**
 * Attachments: `upload-url` and `complete` (ALY-42 BR-09, AC-30, AC-31). Authorization is the page's
 * space, in the order of D-04: resolve the page (an attachment resolves through its own page), read
 * (`KB_NOT_FOUND`), write (`KB_FORBIDDEN`), then validate. Trashed pages answer `KB_NOT_FOUND` (nobody
 * attaches to the trash); an archived project, an orphaned or foreign personal space fall out of the
 * policy (no write / no read).
 *
 * Transaction discipline: the quota transaction holds the per-tenant advisory lock and touches only
 * the database (sums, then the pending row). Every storage call (sign, bounded read, copy, delete)
 * happens before or after it, and the pending -> ready transition is a conditional UPDATE outside
 * any lock. A pending row counts toward the quota until it is completed, deleted or swept.
 *
 * The object is deleted at once and the ROW when the staging token lifetime, 2 h, has passed: a mismatch, an
 * expiry or a failed verification deletes the staged object immediately but keeps the row as a
 * tombstone for the quota accounting.
 *
 * Orphan note: the removal of objects after a commit (stale cleanup here, purge in
 * `attachments-purge.contributor.ts`) is best effort; a failure leaves an object whose key is
 * derivable from ids.
 *
 * Discard keeps the row: after a mismatch, an expiry or a failed verification the
 * staged object is deleted but a Supabase upload token can live up to 2 hours (KB_STAGING_TOKEN_MAX_LIFETIME_MS).
 * The row therefore becomes a TOMBSTONE: status `pending`, token marked
 * expired (`tombstonePending`), size kept, so it keeps counting toward the quota and the per-creator
 * pending cap. A tombstone, like any pending row, is removed only once it is older than the token
 * lifetime: by the opportunistic cleanup of the tenant on each reserve (20 rows per call, the page's own rows first) and by
 * the ALY-42.13 sweeper. AC-31's "delete the row" is met at that point, not at the mismatch.
 *
 * BINDING OBLIGATIONS FOR ALY-42.13, met by `orphans.sweeper.ts` (this slice only self-cleans on reserve):
 *  - pending rows: delete the derived staging and ready keys (`kb/{tenant}/{page}/{staging|ready}/{id}`)
 *    at 1 hour (AC-33), but delete the ROW only when created_at is older than the token lifetime (2 h);
 *  - ready rows: remove the derived staging key again (a re-upload with a still-valid token after the
 *    complete recreates it); the ready object is never rewritten;
 *  - the unreferenced-for-30-days sweep as AC-33 says.
 *
 * Logs carry ids and codes only, never filenames, keys, tokens or URLs (AC-35, NFR-03).
 */
@Injectable()
export class KbAttachmentsService {
  private readonly inFlight = new KbInFlightCounter();
  private readonly instanceInFlight = new KbInFlightCounter();
  private readonly tenantInFlight = new KbInFlightCounter();
  private readonly limits: KbEffectiveLimits;

  constructor(
    private readonly resolver: KbPageResolver,
    private readonly repo: KbAttachmentsRepository,
    private readonly quota: KbAttachmentQuota,
    private readonly storage: KbObjectStorage,
    /** Shared per-user and per-tenant rates (ALY-42.14): the `uploads` bucket (D-19: 30 per minute). */
    @Optional() private readonly rates: KbRateLimiter = new KbRateLimiter(),
    @Optional() limitsConfig: KbLimitsConfig = new KbLimitsConfig(),
  ) {
    this.limits = limitsConfig.values;
  }

  async requestUpload(
    caller: Caller,
    loadPrincipal: () => Promise<KbPrincipal>,
    pageRef: unknown,
    body: { filename?: unknown; mime_type?: unknown; size_bytes?: unknown },
  ): Promise<KbUploadUrl> {
    const slot = callerSlotKey(caller);
    return this.inFlight.run(slot, KB_ATTACHMENT_OPS_IN_FLIGHT_PER_USER, () => this.busy(), async () => {
      const principal = await loadPrincipal();
      const resolved = await this.resolver.resolveReadable(principal, pageRef);
      if (!resolved.capabilities.write) throw kbForbidden();
      if (resolved.page.deletedAt !== null) throw kbNotFound();

      const input = validateUploadRequest(body);
      // Counts every accepted attempt (also those whose upload later fails verification: a
      // delete-and-retry loop is limited too), after the authorization order and the shape checks.
      await this.rates.consume(caller, "uploads", {
        retryAfterSeconds: 10,
        hint: "Too many uploads were requested. Retry shortly.",
      });

      const scope: KbStorageScope = { tenantId: principal.tenantId, pageId: resolved.page.id };
      const id = randomUUID();
      const stagingKey = kbObjectKey(scope, "staging", id);
      const descriptor = resolved.space.descriptor;
      const personalOwner = descriptor.kind === "personal" ? (descriptor.ownerUserId ?? principal.userId) : null;

      const { row, stale } = await this.reserve({
        id,
        tenantId: principal.tenantId,
        pageId: resolved.page.id,
        stagingKey,
        filename: input.filename,
        mimeType: input.mime,
        sizeBytes: input.size,
        createdBy: principal.userId,
        personalOwner,
      });

      // Storage I/O after the commit and the lock release. Stale rows of the tenant were deleted in the
      // transaction; their objects (derived keys) go now, best effort.
      for (const old of stale) {
        // Keys come from the row's OWN tenant and page (the cleanup is tenant wide).
        const own: KbStorageScope = { tenantId: principal.tenantId, pageId: old.pageId };
        await this.removeQuietly(own, [kbObjectKey(own, "staging", old.id), kbObjectKey(own, "ready", old.id)], old.id);
      }
      // A failure of the signing undoes the reservation.
      let upload;
      try {
        upload = await this.storage.createStagingUpload(scope, stagingKey);
      } catch {
        await this.repo.deletePending(principal.tenantId, id).catch(() => undefined);
        this.logFailure("attachment.sign_failed", id);
        throw new ServiceUnavailableException();
      }
      const expiresAt = row.tokenExpiresAt ?? new Date(Date.now() + KB_ATTACHMENT_LIMITS.tokenTtlSeconds * 1000);
      return { attachment_id: id, upload_url: upload.url, token: upload.token, expires_at: expiresAt.toISOString() };
    });
  }

  async complete(
    caller: Caller,
    loadPrincipal: () => Promise<KbPrincipal>,
    attachmentRef: unknown,
  ): Promise<KbAttachment> {
    const slot = callerSlotKey(caller);
    return this.inFlight.run(slot, KB_ATTACHMENT_OPS_IN_FLIGHT_PER_USER, () => this.busy(), () =>
      this.tenantInFlight.run(
        `tenant:${caller.tenantId}`,
        KB_ATTACHMENT_LIMITS.completesInFlightTenant,
        () => this.busy(KB_ATTACHMENT_LIMIT_NAMES.completesInFlight),
        () => this.instanceInFlight.run(
        "instance",
        KB_ATTACHMENT_LIMITS.completesInFlightInstance,
        () => this.busy(KB_ATTACHMENT_LIMIT_NAMES.completesInFlight),
        async () => {
          const principal = await loadPrincipal();
          if (typeof attachmentRef !== "string" || !UUID_PATTERN.test(attachmentRef)) throw kbNotFound();
          const row = await this.repo.findById(principal.tenantId, attachmentRef.toLowerCase());
          if (!row) throw kbNotFound();
          // Authorized by the attachment's own page (AC-32 style); unreadable -> the same KB_NOT_FOUND.
          const resolved = await this.resolver.resolveReadable(principal, row.pageId);
          if (!resolved.capabilities.write) throw kbForbidden();
          if (resolved.page.deletedAt !== null) throw kbNotFound();
          // A pending upload is completed (or discarded) by its creator or by someone who manages the space.
          if (row.status === "pending" && row.createdBy !== principal.userId && !resolved.capabilities.delete) throw kbForbidden();
          return this.finish(row, { tenantId: principal.tenantId, pageId: resolved.page.id });
        },
      ),
      ),
    );
  }

  /**
   * `DELETE /attachments/:attachment` (AC-33). Authorized by the attachment's own page: read
   * (`KB_NOT_FOUND`), write (`KB_FORBIDDEN`), then the page must be live (a trashed page is
   * read-only, like `complete`: `KB_NOT_FOUND`). A pending row is deleted by its creator or by
   * someone who manages the space.
   *
   *  - READY: the row is deleted first (the conditional DELETE is the decision), then the ready object
   *    and the derived staging key are removed after the commit, best effort (a failure is logged and
   *    leaves a row-less object under `kb/{tenant}/{page}/` for the prefix sweep of operations).
   *  - PENDING: the same path as a failed verification (`discard`): objects removed, row kept as a
   *    TOMBSTONE until the staging token lifetime has passed; the orphans sweeper deletes it then.
   *
   * Repeating the call answers `{ id }` again while the row exists (a tombstone, or a ready row deleted
   * by a racing call); once the row is gone nobody can authorize by its page, so it is `KB_NOT_FOUND`.
   * `kb-attachment:<id>` references left in page content are NOT rewritten: they dangle and resolve to
   * `KB_NOT_FOUND`, and every version that mentions the id keeps its text.
   */
  async remove(
    caller: Caller,
    loadPrincipal: () => Promise<KbPrincipal>,
    attachmentRef: unknown,
  ): Promise<KbAttachmentDeleteResult> {
    const slot = callerSlotKey(caller);
    return this.inFlight.run(slot, KB_ATTACHMENT_OPS_IN_FLIGHT_PER_USER, () => this.busy(), async () => {
      const principal = await loadPrincipal();
      if (typeof attachmentRef !== "string" || !UUID_PATTERN.test(attachmentRef)) throw kbNotFound();
      const row = await this.repo.findById(principal.tenantId, attachmentRef.toLowerCase());
      if (!row) throw kbNotFound();
      const resolved = await this.resolver.resolveReadable(principal, row.pageId);
      if (!resolved.capabilities.write) throw kbForbidden();
      if (resolved.page.deletedAt !== null) throw kbNotFound();
      if (row.status === "pending" && row.createdBy !== principal.userId && !resolved.capabilities.delete) throw kbForbidden();
      const scope: KbStorageScope = { tenantId: principal.tenantId, pageId: resolved.page.id };
      if (row.status === "pending") {
        await this.discard(row, scope);
        return { id: row.id };
      }
      const deleted = await this.repo.deleteReady(principal.tenantId, row.id);
      if (deleted) {
        await this.removeQuietly(scope, [kbObjectKey(scope, "ready", row.id), kbObjectKey(scope, "staging", row.id)], row.id);
      }
      return { id: row.id };
    });
  }

  // -------------------------------------------------------------------------------------------

  private async reserve(args: {
    id: string;
    tenantId: string;
    pageId: string;
    stagingKey: string;
    filename: string;
    mimeType: KbAttachmentMime;
    sizeBytes: number;
    createdBy: string;
    personalOwner: string | null;
  }): Promise<{ row: KbAttachmentRecord; stale: Array<{ id: string; pageId: string }> }> {
    try {
      return await this.repo.transaction(async (tx) => {
        await this.repo.setLockTimeout(tx, KB_LIMITS.lockTimeout);
        // The quota helper takes the tenant lock first; every sum and the insert below run under it.
        let stale: Array<{ id: string; pageId: string }> = [];
        await this.quota.assertWithinQuota(tx, {
          tenantId: args.tenantId,
          additionalBytes: args.sizeBytes,
          personalOwnerUserId: args.personalOwner,
          // Under the lock and before the sums: abandoned uploads of this page free their bytes first.
          afterLock: async () => {
            stale = await this.repo.deleteStalePending(tx, {
              tenantId: args.tenantId,
              pageId: args.pageId,
              olderThanSeconds: TOKEN_LIFETIME_SECONDS,
              limit: KB_ATTACHMENT_LIMITS.staleCleanupPerReserve,
            });
          },
        });
        const pendingBytes = await this.repo.sumCreatorPendingBytes(tx, args.tenantId, args.createdBy, TOKEN_LIFETIME_SECONDS);
        if (pendingBytes + args.sizeBytes > KB_ATTACHMENT_LIMITS.pendingBytesPerCreator) {
          throw kbLimitExceeded(KB_ATTACHMENT_LIMIT_NAMES.pendingBytes, {
            hint: "Complete or wait for your earlier uploads before starting more.",
          });
        }
        const count = await this.repo.countPageAttachments(tx, args.tenantId, args.pageId);
        if (count >= this.limits.attachmentsPerPage) {
          throw kbLimitExceeded(KB_ATTACHMENT_LIMIT_NAMES.perPage, { hint: "Delete attachments of this page before adding more." });
        }
        const row = await this.repo.insertPending(tx, {
          id: args.id,
          tenantId: args.tenantId,
          pageId: args.pageId,
          stagingKey: args.stagingKey,
          filename: sanitizeFilename(args.filename),
          mimeType: args.mimeType,
          sizeBytes: args.sizeBytes,
          createdBy: args.createdBy,
          tokenTtlSeconds: KB_ATTACHMENT_LIMITS.tokenTtlSeconds,
        });
        return { row, stale };
      });
    } catch (error) {
      if (isLockTimeout(error) || isTransactionExpired(error)) throw spaceWriteContention();
      // The page was purged between the resolve and the insert: foreign key violation.
      if (isForeignKeyViolation(error)) throw kbNotFound();
      throw error;
    }
  }

  private async finish(row: KbAttachmentRecord, scope: KbStorageScope): Promise<KbAttachment> {
    if (row.status === "ready") return toContract(row); // idempotent; the ready object is never rewritten
    if (!row.stagingKey || !isAllowedAttachmentMime(row.mimeType)) {
      await this.discard(row, scope);
      throw kbInvalidContent("attachment.upload_invalid");
    }
    if (row.expired) {
      await this.discard(row, scope);
      throw kbInvalidContent("attachment.upload_expired", "Request a new upload.");
    }

    let read;
    try {
      read = await this.storage.readBounded(scope, row.stagingKey, row.sizeBytes);
    } catch {
      this.logFailure("attachment.read_failed", row.id);
      throw new ServiceUnavailableException();
    }
    // Not uploaded (yet): the row stays pending until its token expires; the client may upload and complete again.
    if (read === null) throw kbInvalidContent("attachment.not_uploaded", "Upload the file with the issued URL first.");

    const verdict = read.truncated
      ? ({ ok: false, rule: "attachment.size_mismatch" } as const)
      : verifyAttachment(read.bytes, row.mimeType, row.sizeBytes);
    if (!verdict.ok) {
      await this.discard(row, scope);
      throw kbInvalidContent(verdict.rule);
    }

    const readyKey = kbObjectKey(scope, "ready", row.id);
    // The ready object is WRITTEN from the verified bytes with the verified type, never copied: a copy
    // would keep the uploader-controlled Content-Type of the staging object (AC-32).
    const put = () =>
      this.storage.putVerified(scope, readyKey, read.bytes, { contentType: row.mimeType, cacheControl: READY_CACHE_CONTROL_SECONDS });
    try {
      await put();
    } catch {
      // A racing complete, or an earlier attempt that crashed before markReady, may have written it
      // already (no overwrite). The ready row wins; a leftover object is accepted only when it is
      // byte-identical to what was just verified (same length and sha256), else it is removed and
      // the write is tried once more.
      const current = await this.repo.findById(row.tenantId, row.id);
      if (current?.status === "ready") return toContract(current);
      const matches = await this.readyMatches(scope, readyKey, row.sizeBytes, verdict.sha256);
      if (matches === "unknown") {
        // A transient read failure is not a mismatch: never remove an object we could not compare.
        this.logFailure("attachment.verify_existing_failed", row.id);
        throw new ServiceUnavailableException();
      }
      if (matches === "mismatch") {
        try {
          await this.storage.remove(scope, [readyKey]);
          await put();
        } catch {
          this.logFailure("attachment.put_failed", row.id);
          throw new ServiceUnavailableException();
        }
      }
    }

    const ready = await this.repo.markReady(row.tenantId, row.id, {
      storageKey: readyKey,
      sha256: verdict.sha256,
      width: verdict.width,
      height: verdict.height,
    });
    if (!ready) {
      const current = await this.repo.findById(row.tenantId, row.id);
      if (current?.status === "ready") return toContract(current); // the winner's object stays untouched
      // The row vanished (sweeper or purge) or its token expired while we verified (tombstone):
      // never leave the object behind, and an expired row never becomes ready.
      if (current?.status === "pending") {
        await this.discard(current, scope);
        throw kbInvalidContent("attachment.upload_expired", "Request a new upload.");
      }
      await this.removeQuietly(scope, [readyKey], row.id);
      throw kbNotFound();
    }
    await this.removeQuietly(scope, [row.stagingKey], row.id);
    return toContract(ready);
  }

  /**
   * Mismatch or expiry: delete the staged object, then the row. When the object cannot be deleted the
   * row stays pending (its key is known to the sweeper and the purge), so no object is ever left
   * without a row.
   */
  private async discard(row: KbAttachmentRecord, scope: KbStorageScope): Promise<void> {
    // The derived ready key too: an earlier attempt may have written it before it crashed.
    const keys = [kbObjectKey(scope, "staging", row.id), kbObjectKey(scope, "ready", row.id)];
    try {
      await this.storage.remove(scope, keys);
    } catch {
      this.logFailure("attachment.discard_object_failed", row.id);
    }
    // Tombstone either way (see the class doc); a failed object delete is retried by the next complete,
    // the opportunistic cleanup and the sweeper, and the row keeps counting meanwhile.
    await this.repo.tombstonePending(row.tenantId, row.id).catch(() => this.logFailure("attachment.discard_row_failed", row.id));
  }

  /** "unknown" = the comparison itself failed (storage error); only a completed comparison may justify a removal. */
  private async readyMatches(scope: KbStorageScope, key: string, size: number, sha256: string): Promise<"match" | "mismatch" | "unknown"> {
    try {
      const read = await this.storage.readBounded(scope, key, size);
      if (read === null) return "mismatch";
      return !read.truncated && read.bytes.length === size && digest(read.bytes) === sha256 ? "match" : "mismatch";
    } catch {
      return "unknown";
    }
  }

  private async removeQuietly(scope: KbStorageScope, keys: string[], id: string): Promise<void> {
    try {
      await this.storage.remove(scope, keys);
    } catch {
      this.logFailure("attachment.remove_failed", id);
    }
  }

  private busy(limit: string = KB_LIMIT_NAMES.concurrentWrites) {
    return kbLimitExceeded(limit, { status: 429, headers: { "Retry-After": "1" }, hint: "Too many attachment calls are in progress. Retry shortly." });
  }

  private logFailure(code: string, attachmentId: string): void {
    try {
      LoggerService.logWarn("kb attachment storage step failed", {
        service: "KbAttachmentsService",
        method: "attachments",
        data: { code, attachment_id: attachmentId },
      });
    } catch {
      /* logging never changes the outcome */
    }
  }
}

function toContract(row: KbAttachmentRecord): KbAttachment {
  return {
    id: row.id,
    page_id: row.pageId,
    status: row.status,
    mime_type: row.mimeType,
    size_bytes: row.sizeBytes,
    width: row.width,
    height: row.height,
    sha256: row.sha256,
  };
}

function isForeignKeyViolation(error: unknown): boolean {
  const e = error as { code?: unknown; meta?: { code?: unknown }; message?: unknown } | null;
  if (!e || typeof e !== "object") return false;
  if (e.code === "P2003") return true;
  if (e.meta?.code === "23503") return true;
  return typeof e.message === "string" && /\b23503\b/.test(e.message);
}

/** Validates the body (AC-30): shape, allowlisted type, size cap. Messages never echo the values. */
export function validateUploadRequest(body: unknown): { filename: string; mime: KbAttachmentMime; size: number } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const { filename, mime_type: mime, size_bytes: size } = b;
  if (
    typeof filename !== "string" ||
    filename.trim().length === 0 ||
    filename.length > FILENAME_INPUT_MAX ||
    typeof mime !== "string" ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size <= 0
  ) {
    throw kbInvalidContent("attachment.invalid_input", "Send filename, mime_type and a positive integer size_bytes.");
  }
  if (!isAllowedAttachmentMime(mime)) {
    throw kbInvalidContent("attachment.type_not_allowed", "Allowed types: PNG, JPEG, WebP, GIF, PDF, plain text and CSV.");
  }
  if (size > KB_ATTACHMENT_TYPES[mime].maxBytes) {
    throw kbLimitExceeded(KB_ATTACHMENT_LIMIT_NAMES.size, { hint: "The file is larger than the limit for its type." });
  }
  return { filename, mime, size };
}
