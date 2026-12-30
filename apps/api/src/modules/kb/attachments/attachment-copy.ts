import { randomUUID } from "node:crypto";
import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { KbContentValidationGate } from "../content/content-validation-gate.js";
import { KbDomainError, kbInvalidContent, kbLimitExceeded } from "../kb.errors.js";
import { KbLimitsConfig } from "../limits/kb-limits-config.js";
import { KbPageResolver } from "../pages/kb-page-resolver.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";
import { isAllowedAttachmentMime } from "./attachment-config.js";
import { KbAttachmentQuota } from "./attachment-quota.js";
import { KbAttachmentsRepository } from "./attachments.repository.js";
import { KbObjectStorage, kbObjectKey, KbStorageObjectMissing, KbStorageScope } from "./kb-object-storage.js";

/** One attachment duplicated by a copy: the source row facts and the ids and keys of the duplicate. */
export interface AttachmentCopyEntry {
  oldId: string;
  newId: string;
  sourcePageId: string;
  mimeType: string;
  sizeBytes: number;
  filename: string;
  sha256: string;
  width: number | null;
  height: number | null;
}

export interface AttachmentCopyPlan {
  /** The Markdown with every reference rewritten to the new ids (the text the page is created with). */
  contentMd: string;
  entries: AttachmentCopyEntry[];
  totalBytes: number;
}

/**
 * A `kb-attachment:<uuid>` reference written as one literal token (any letter case, no escapes, blanks
 * or percent-encoding), at a scheme boundary (not inside a longer scheme, path, query or word). Any other spelling the guard also accepts is left alone
 * here and is caught by the verification below.
 */
const CANONICAL_REF =
  /(?<![A-Za-z0-9+.\-/\\:=?#&@%_~])(kb-attachment:)([0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})(?![0-9A-Za-z-])/gi;

/**
 * Rewrites the literal references (`kb-attachment:<uuid>`, the id compared in lower case) of `md`
 * through `idMap`. It is a replace of the whole scheme-and-id token bounded on both sides, never a
 * substring or partial-id replace. Code text that spells such a reference is rewritten too (a pointer
 * to the source's attachment in the copy would be meaningless). Spellings that are not one literal
 * token (percent-encoded characters, blanks or escapes inside) are NOT touched: the caller extracts
 * the references of the result with the guard's own extractor and refuses the copy when anything but
 * the new ids remains (`verifyRewrite`), so a reference can never be left pointing at the source.
 */
export function rewriteAttachmentRefs(md: string, idMap: ReadonlyMap<string, string>): string {
  return md.replace(CANONICAL_REF, (whole, scheme: string, id: string) => {
    const next = idMap.get(id.toLowerCase());
    return next === undefined ? whole : `${scheme}${next}`;
  });
}

/** The references of the rewritten text must be exactly the new ids: nothing old left, nothing unknown. */
export function verifyRewrite(extracted: readonly string[], newIds: readonly string[]): boolean {
  if (extracted.length !== newIds.length) return false;
  const expected = new Set(newIds);
  return extracted.every((id) => expected.has(id));
}

const UNAVAILABLE_HINT =
  "Every image and file of the page must be a ready attachment you can read. Remove the reference or ask the owner.";
const UNSUPPORTED_HINT =
  "An attachment reference is not written as kb-attachment:<id>. Rewrite it in that form and copy again.";

/**
 * Attachment duplication of a copy to another space (ALY-42 AC-58, D-122, BR-17). Steps, in the order
 * the copy service calls them:
 *
 *  1. `plan` (outside any lock): extracts the `kb-attachment:` ids of the content through the isolated
 *     pool under the caller's in-flight cap, requires each to be a READY attachment of a LIVE page the
 *     caller can read (any other case is `KB_INVALID_CONTENT` `attachment.copy_unavailable`, one rule
 *     for unknown, pending, foreign, unreadable and trashed so nothing is revealed), mints the new ids
 *     and rewrites the text, then extracts again and refuses (`attachment.copy_unsupported_reference`)
 *     when a reference is spelled non canonically and survived the rewrite.
 *  2. `copyObjects` (before the transaction, never inside it): server-side object copies to
 *     `kb/{tenant}/{new page}/ready/{new id}`, each followed by the assertion that the copy kept the
 *     verified Content-Type of the source row. The source ready object was written by `putVerified`
 *     from verified bytes, so a server-side copy keeps a trusted type.
 *  3. `insertRows` (inside the copy transaction, after the space-tree lock and the page row): the tenant
 *     quota and the personal cap under the tenant lock with the TOTAL duplicated bytes, then one ready
 *     row per entry, owned by the new page (never shared with the source: purging the source leaves the
 *     copy and its images intact).
 *  4. `removeCopied` (compensation): deletes the copied objects when the page was not committed.
 *
 * Lock order: space-tree lock, page rows, tenant quota lock (the quota helper takes it itself). Logs
 * carry ids and codes only.
 *
 * Notes (accepted decisions):
 *  - Rewrite scope: the isolated extractor answers ids only (no offsets), so the rewrite is a literal
 *    replace over the whole text and also rewrites a mapped id spelled inside a code span or fence. The
 *    content cannot become wrong (the text is a literal there and the verification still requires exactly
 *    the new ids among the real references); ids that are NOT references of the content are untouched.
 *  - Quota: a non-locking pre-check (`peekWithinQuota`) refuses an obviously oversized copy before any
 *    object is copied; the locked check in `insertRows` is the authority.
 *  - A copy that was refused or failed deletes its objects (`removeCopied`); when that cleanup itself
 *    fails (or the commit outcome is unknown) row-less objects stay under `kb/{tenant}/{newPage}/`.
 *  - Accepted: restoring a trashed Inbox leaves two root pages titled `Inbox` (the new one is referenced);
 *    a copy with attachments spends 2 units of the `creates` rate; capture requires `content_md` as the
 *    contract says.
 */
@Injectable()
export class KbAttachmentCopier {
  private readonly attachmentsPerPage: () => number;

  constructor(
    private readonly resolver: KbPageResolver,
    private readonly repo: KbAttachmentsRepository,
    private readonly quota: KbAttachmentQuota,
    private readonly storage: KbObjectStorage,
    private readonly gate: KbContentValidationGate,
    limits: KbLimitsConfig,
  ) {
    this.attachmentsPerPage = () => limits.values.attachmentsPerPage;
  }

  async plan(
    principal: KbPrincipal,
    contentMd: string,
    target: { personalOwnerUserId: string | null },
  ): Promise<AttachmentCopyPlan | null> {
    if (contentMd.length === 0) return null;
    const ids = await this.gate.extractAttachmentIds(principal, contentMd);
    if (ids.length === 0) return null;
    if (ids.length > this.attachmentsPerPage()) {
      throw kbLimitExceeded("attachments_per_page", { hint: "A page holds at most 50 attachments. Remove some before copying." });
    }

    const rows = await this.repo.findByIds(principal.tenantId, ids);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const readable = new Map<string, boolean>();
    const entries: AttachmentCopyEntry[] = [];
    for (const id of ids) {
      const row = byId.get(id);
      if (!row || row.status !== "ready" || row.sha256 === null || !isAllowedAttachmentMime(row.mimeType)) {
        throw kbInvalidContent("attachment.copy_unavailable", UNAVAILABLE_HINT);
      }
      const scope: KbStorageScope = { tenantId: principal.tenantId, pageId: row.pageId };
      // The delivery rule of the download service: only the derived ready key is ever read.
      if (row.tenantId !== principal.tenantId || row.storageKey !== kbObjectKey(scope, "ready", row.id)) {
        throw kbInvalidContent("attachment.copy_unavailable", UNAVAILABLE_HINT);
      }
      let ok = readable.get(row.pageId);
      if (ok === undefined) {
        ok = await this.canReadLivePage(principal, row.pageId);
        readable.set(row.pageId, ok);
      }
      if (!ok) throw kbInvalidContent("attachment.copy_unavailable", UNAVAILABLE_HINT);
      entries.push({
        oldId: row.id,
        newId: randomUUID(),
        sourcePageId: row.pageId,
        mimeType: row.mimeType,
        sizeBytes: row.sizeBytes,
        filename: row.filename,
        sha256: row.sha256,
        width: row.width,
        height: row.height,
      });
    }

    // Cheap NON-LOCKING quota pre-check before any text work or object copy (cost amplification): the
    // locked check in `insertRows` stays the authority when a concurrent copy wins after this passed.
    await this.quota.peekWithinQuota({
      tenantId: principal.tenantId,
      additionalBytes: entries.reduce((n, e) => n + e.sizeBytes, 0),
      personalOwnerUserId: target.personalOwnerUserId,
    });

    const idMap = new Map(entries.map((e) => [e.oldId, e.newId]));
    const rewritten = rewriteAttachmentRefs(contentMd, idMap);
    const after = await this.gate.extractAttachmentIds(principal, rewritten);
    if (!verifyRewrite(after, entries.map((e) => e.newId))) {
      throw kbInvalidContent("attachment.copy_unsupported_reference", UNSUPPORTED_HINT);
    }
    return { contentMd: rewritten, entries, totalBytes: entries.reduce((n, e) => n + e.sizeBytes, 0) };
  }

  /** Server-side copies under the target page prefix; throws after logging, leaving `removeCopied` to the caller. */
  async copyObjects(tenantId: string, targetPageId: string, plan: AttachmentCopyPlan): Promise<void> {
    const target: KbStorageScope = { tenantId, pageId: targetPageId };
    for (const entry of plan.entries) {
      const from = { scope: { tenantId, pageId: entry.sourcePageId }, key: kbObjectKey({ tenantId, pageId: entry.sourcePageId }, "ready", entry.oldId) };
      const to = { scope: target, key: kbObjectKey(target, "ready", entry.newId) };
      try {
        await this.storage.copy(from, to);
      } catch (error) {
        if (error instanceof KbStorageObjectMissing) {
          // The source object vanished between the plan and the copy: the attachment is not available.
          this.logFailure("attachment.copy_source_missing", entry.oldId);
          throw kbInvalidContent("attachment.copy_unavailable", UNAVAILABLE_HINT);
        }
        this.logFailure("attachment.copy_object_failed", entry.oldId);
        throw new ServiceUnavailableException();
      }
      let type: string | null;
      try {
        type = await this.storage.contentTypeOf(target, to.key);
      } catch {
        this.logFailure("attachment.copy_type_check_failed", entry.oldId);
        throw new ServiceUnavailableException();
      }
      if (type !== entry.mimeType.toLowerCase()) {
        this.logFailure("attachment.copy_type_mismatch", entry.oldId);
        throw kbInvalidContent("attachment.copy_unavailable", UNAVAILABLE_HINT);
      }
    }
  }

  /** Inside the copy transaction (see the class doc): quota and personal cap, then the rows. */
  async insertRows(
    tx: Prisma.TransactionClient,
    args: { tenantId: string; targetPageId: string; plan: AttachmentCopyPlan; actorId: string; personalOwnerUserId: string | null },
  ): Promise<void> {
    const { tenantId, targetPageId, plan, actorId, personalOwnerUserId } = args;
    await this.quota.assertWithinQuota(tx, { tenantId, additionalBytes: plan.totalBytes, personalOwnerUserId });
    const target: KbStorageScope = { tenantId, pageId: targetPageId };
    for (const entry of plan.entries) {
      await this.repo.insertReadyCopy(tx, {
        id: entry.newId,
        tenantId,
        pageId: targetPageId,
        storageKey: kbObjectKey(target, "ready", entry.newId),
        filename: entry.filename,
        mimeType: entry.mimeType,
        sizeBytes: entry.sizeBytes,
        sha256: entry.sha256,
        width: entry.width,
        height: entry.height,
        createdBy: actorId,
      });
    }
  }

  /** Compensation: removes every object a copy attempt may have written (a missing object is not an error). */
  async removeCopied(tenantId: string, targetPageId: string, plan: AttachmentCopyPlan): Promise<void> {
    const target: KbStorageScope = { tenantId, pageId: targetPageId };
    const keys = plan.entries.map((e) => kbObjectKey(target, "ready", e.newId));
    if (keys.length === 0) return;
    try {
      await this.storage.remove(target, keys);
    } catch {
      this.logFailure("attachment.copy_cleanup_failed", targetPageId);
    }
  }

  private async canReadLivePage(principal: KbPrincipal, pageId: string): Promise<boolean> {
    try {
      const resolved = await this.resolver.resolveReadable(principal, pageId);
      return resolved.page.deletedAt === null;
    } catch (error) {
      if (error instanceof KbDomainError && error.code === "KB_NOT_FOUND") return false;
      throw error;
    }
  }

  private logFailure(code: string, id: string): void {
    try {
      LoggerService.logWarn("kb attachment copy step failed", {
        service: "KbAttachmentCopier",
        method: "copy",
        data: { code, id },
      });
    } catch {
      /* logging never changes the outcome */
    }
  }
}
