import { Injectable, ServiceUnavailableException, Optional } from "@nestjs/common";
import { LoggerService } from "../../../common/logging/logger.service.js";
import type { KbSignedUrl, KbSignedUrlBatch } from "../kb.contract.js";
import { kbInvalidContent, kbLimitExceeded, kbNotFound } from "../kb.errors.js";
import { callerSlotKey, KbInFlightCounter } from "../limits/kb-in-flight.js";
import { KbRateLimiter } from "../limits/kb-rate-limiter.js";
import { KbPageResolver } from "../pages/kb-page-resolver.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";
import { KB_ATTACHMENT_LIMITS } from "./attachment-config.js";
import { deliveryOf } from "./attachment-delivery.js";
import { KbAttachmentRecord, KbAttachmentsRepository } from "./attachments.repository.js";
import { KbObjectStorage, kbObjectKey, KbStorageScope } from "./kb-object-storage.js";

export const KB_DOWNLOAD_LIMIT_NAMES = {
  batch: "attachment_sign_batch",
  rate: "attachment_reads_per_minute",
} as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Signed URLs requested from the storage at once inside one batch. */
const SIGN_CONCURRENCY = 10;

interface Caller {
  tenantId: string;
  userId: string;
}

/**
 * Signed downloads of attachments (ALY-42 AC-32, AC-55, D-14). The client never receives a key or a
 * path, only a signed URL of at most 60 seconds of the READY object.
 *
 * Authorization (D-04): the attachment is resolved through its OWN page (`resolveReadable`, so a
 * page the caller cannot read, another tenant or another user's personal page is the same
 * `KB_NOT_FOUND` as an unknown id). Then the state: a pending row (a tombstone included), a trashed
 * page and a row whose stored type is not on the allowlist are `KB_NOT_FOUND` too, because there is
 * nothing to download. A trashed page is refused even to a caller who can write: trash is read-only
 * except restore (AC-22).
 *
 * Delivery: images are signed inline; pdf, text and csv are signed with `downloadAs` (the sanitized
 * filename, which appears nowhere else) so the storage serves them as attachments. The Content-Type of
 * the object is the verified type the server wrote with `putVerified`. What this code does NOT set:
 * `nosniff`, the sandbox CSP and the literal `Content-Disposition` of the object response belong to the
 * storage service (post-deploy smoke step in attachment-config.ts); the `/url` and `/sign` JSON
 * responses carry `nosniff`, the CSP and `no-store` from the controller.
 *
 * Batch (AC-55): the page is authorized once; ids of other pages, other tenants and unknown ids make
 * the WHOLE request `KB_NOT_FOUND` (no partial answer that tells which id exists elsewhere), and so do
 * ids of this page that are still pending (no existence bit for an upload in progress). Ids are deduplicated, the answer keeps
 * the request order, and a user is held to a per-minute window (per instance, the shared
 * `KbRateLimiter` of ALY-42.14) and to a bounded number of calls in flight.
 *
 * Logs carry ids and codes only.
 */
@Injectable()
export class KbAttachmentDownloadService {
  private readonly inFlight = new KbInFlightCounter();

  constructor(
    private readonly resolver: KbPageResolver,
    private readonly repo: KbAttachmentsRepository,
    private readonly storage: KbObjectStorage,
    /** Shared per-user and per-tenant rates (ALY-42.14): buckets `attachmentReads` and `signBatches`. */
    @Optional() private readonly rates: KbRateLimiter = new KbRateLimiter(),
  ) {}

  private spend(caller: Caller, bucket: "attachmentReads" | "signBatches", weight = 1): Promise<void> {
    return this.rates.consume(caller, bucket, {
      weight,
      retryAfterSeconds: 10,
      hint: "Too many download links were requested. Retry shortly.",
    });
  }

  async url(caller: Caller, loadPrincipal: () => Promise<KbPrincipal>, attachmentRef: unknown): Promise<KbSignedUrl> {
    const slot = callerSlotKey(caller);
    return this.inFlight.run(slot, KB_ATTACHMENT_LIMITS.readsInFlightPerUser, () => this.busy(), async () => {
      const principal = await loadPrincipal();
      if (typeof attachmentRef !== "string" || !UUID_PATTERN.test(attachmentRef)) throw kbNotFound();
      const row = await this.repo.findById(principal.tenantId, attachmentRef.toLowerCase());
      if (!row) throw kbNotFound();
      const resolved = await this.resolver.resolveReadable(principal, row.pageId);
      if (resolved.page.deletedAt !== null) throw kbNotFound();
      await this.spend(caller, "attachmentReads");
      const scope: KbStorageScope = { tenantId: principal.tenantId, pageId: resolved.page.id };
      if (resolved.page.id !== row.pageId) throw kbNotFound();
      const [item] = await this.sign(scope, [row]);
      if (!item) throw kbNotFound();
      return item;
    });
  }

  async signBatch(
    caller: Caller,
    loadPrincipal: () => Promise<KbPrincipal>,
    pageRef: unknown,
    body: { attachment_ids?: unknown },
  ): Promise<KbSignedUrlBatch> {
    const slot = callerSlotKey(caller);
    return this.inFlight.run(slot, KB_ATTACHMENT_LIMITS.readsInFlightPerUser, () => this.busy(), async () => {
      const principal = await loadPrincipal();
      const resolved = await this.resolver.resolveReadable(principal, pageRef);
      if (resolved.page.deletedAt !== null) throw kbNotFound();

      const raw = (body && typeof body === "object" ? body : {}).attachment_ids;
      if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) {
        throw kbInvalidContent("attachment.invalid_input", "Send attachment_ids as a list of attachment ids.");
      }
      if (raw.length > KB_ATTACHMENT_LIMITS.signBatchMax) {
        throw kbLimitExceeded(KB_DOWNLOAD_LIMIT_NAMES.batch, { hint: "Send at most 50 attachment ids per call." });
      }
      await this.spend(caller, "signBatches");

      // Deduplicated, request order kept. A value that is not an id cannot belong to the page.
      const ids: string[] = [];
      for (const value of raw as string[]) {
        if (!UUID_PATTERN.test(value)) throw kbNotFound();
        const id = value.toLowerCase();
        if (!ids.includes(id)) ids.push(id);
      }
      if (ids.length === 0) return { items: [] };
      // Each distinct id is a read of the per-user window as well (a batch is not a way around it).
      await this.spend(caller, "attachmentReads", ids.length);

      const rows = await this.repo.findOfPage(principal.tenantId, resolved.page.id, ids);
      const byId = new Map(rows.map((r) => [r.id, r]));
      if (ids.some((id) => !byId.has(id))) throw kbNotFound(); // other page, other tenant or unknown: the whole request
      // Pending rows (tombstones included) are not signable and, like unknown ids, make the call 404:
      // a caller cannot learn whether an id is a pending upload of the page.
      if (ids.some((id) => byId.get(id)!.status !== "ready")) throw kbNotFound();
      const ordered = ids.map((id) => byId.get(id)!);
      const scope: KbStorageScope = { tenantId: principal.tenantId, pageId: resolved.page.id };
      return { items: await this.sign(scope, ordered) };
    });
  }

  /** Signs the ready rows of one page; rows that cannot be delivered (no key, unknown type) are left out. */
  private async sign(scope: KbStorageScope, rows: KbAttachmentRecord[]): Promise<KbSignedUrl[]> {
    const ttl = KB_ATTACHMENT_LIMITS.downloadTtlSeconds;
    const deliverable = rows.filter((row) => {
      if (row.status !== "ready" || row.pageId !== scope.pageId || row.tenantId !== scope.tenantId) return false;
      return row.storageKey === kbObjectKey(scope, "ready", row.id) && deliveryOf(row.mimeType, row.filename) !== null;
    });
    const out: KbSignedUrl[] = [];
    for (let i = 0; i < deliverable.length; i += SIGN_CONCURRENCY) {
      const chunk = deliverable.slice(i, i + SIGN_CONCURRENCY);
      const signed = await Promise.all(
        chunk.map(async (row) => {
          const delivery = deliveryOf(row.mimeType, row.filename)!;
          // `expires_at` is computed BEFORE signing, so it is never later than the real expiry.
          const expiresAt = new Date(Date.now() + ttl * 1000);
          try {
            const url = await this.storage.createSignedReadUrl(
              scope,
              kbObjectKey(scope, "ready", row.id),
              ttl,
              delivery.downloadAs === null ? {} : { downloadAs: delivery.downloadAs },
            );
            return { id: row.id, url, expires_at: expiresAt.toISOString() };
          } catch {
            this.logFailure("attachment.sign_read_failed", row.id);
            throw new ServiceUnavailableException();
          }
        }),
      );
      out.push(...signed);
    }
    return out;
  }

  private busy() {
    return kbLimitExceeded(KB_DOWNLOAD_LIMIT_NAMES.rate, {
      status: 429,
      headers: { "Retry-After": "1" },
      hint: "Too many attachment calls are in progress. Retry shortly.",
    });
  }

  private logFailure(code: string, attachmentId: string): void {
    try {
      LoggerService.logWarn("kb attachment download step failed", {
        service: "KbAttachmentDownloadService",
        method: "download",
        data: { code, attachment_id: attachmentId },
      });
    } catch {
      /* logging never changes the outcome */
    }
  }
}
