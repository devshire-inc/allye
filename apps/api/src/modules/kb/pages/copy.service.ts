import { randomUUID } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { AttachmentCopyPlan, KbAttachmentCopier } from "../attachments/attachment-copy.js";
import type { KbCreateResult } from "../kb.contract.js";
import { kbLimitExceeded, kbNotFound } from "../kb.errors.js";
import { callerSlotKey, KbInFlightCounter, KB_COPIES_IN_FLIGHT_PER_USER } from "../limits/kb-in-flight.js";
import { KB_LIMIT_NAMES } from "../limits/kb-limits.js";
import { KbRateLimiter } from "../limits/kb-rate-limiter.js";
import type { SourceContext } from "../context/source-context.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";
import { KbPageResolver } from "./kb-page-resolver.js";
import { KbPagesRepository } from "./kb-pages.repository.js";
import { KbPagesService } from "./kb-pages.service.js";
import { markPageDirty } from "./save-hooks.js";

export interface CopyPageInput {
  /** Target space UUID, `~me` (or `_company` / a project key, like a create). */
  space: unknown;
  parent?: unknown;
}

/**
 * Copy to space (ALY-42 AC-58, D-122, BR-17): the only way content crosses spaces. A NEW page with
 * the source's current title and content in a space the caller can write, created through the normal
 * create path (`KbPagesService.createWithExtras`): the same authorization order, `creates` rate, caps,
 * space-tree lock, single `created` event, save hooks (daily and agent caps) and link extraction of the
 * final text. Authorization (D-04): source resolved and read-checked (`KB_NOT_FOUND`), then the target
 * space and parent (another tenant, unknown or unreadable: `KB_NOT_FOUND`; read but not write:
 * `KB_FORBIDDEN`), then the attachments and the content.
 *
 * Attachments: every `kb-attachment:` of the content is duplicated (see `KbAttachmentCopier`): objects
 * are copied server-side BEFORE the transaction under the new page's prefix (the page id is generated
 * up front), the new rows, the quota and personal cap check and the `copied_from` event are written in
 * the one create transaction, and the copied objects are deleted when the page was not committed. A
 * copy with attachments spends one more unit of the `creates` rate (two in all).
 *
 * `copied_from` event: `page_id` = the COPY, `related_page_id` = the SOURCE, as the redaction slice
 * reads it (AC-25). No route lists page events: the only reader is the redaction listing, which
 * returns a copy only to a caller who can read the copy's space. The rule "shown only to callers who
 * can read the source" is therefore a constraint on any future reader of the table.
 *
 * Not delegated to the MCP (AC-36). Logs carry ids and codes only.
 */
@Injectable()
export class KbCopyService {
  private readonly inFlight = new KbInFlightCounter();

  constructor(
    private readonly pages: KbPagesService,
    private readonly resolver: KbPageResolver,
    private readonly repository: KbPagesRepository,
    private readonly copier: KbAttachmentCopier,
    private readonly rates: KbRateLimiter,
  ) {}

  async copy(principal: KbPrincipal, source: SourceContext, pageRef: unknown, input: CopyPageInput): Promise<KbCreateResult> {
    const slot = callerSlotKey(principal);
    return this.inFlight.run(
      slot,
      KB_COPIES_IN_FLIGHT_PER_USER,
      () =>
        kbLimitExceeded(KB_LIMIT_NAMES.concurrentWrites, {
          status: 429,
          headers: { "Retry-After": "1" },
          hint: "A copy is already in progress. Retry shortly.",
        }),
      () => this.run(principal, source, pageRef, input),
    );
  }

  private async run(principal: KbPrincipal, source: SourceContext, pageRef: unknown, input: CopyPageInput): Promise<KbCreateResult> {
    // (1) + (2): the source, read check. A trashed source is not copied (nobody reads the trash here).
    const src = await this.resolver.resolveReadable(principal, pageRef, { includeContent: true });
    if (src.page.deletedAt !== null) throw kbNotFound();
    const sourceTitle = src.page.title;
    const sourceContent = src.page.contentMd ?? "";
    const sourcePageId = src.page.id;

    const newPageId = randomUUID();
    let plan: AttachmentCopyPlan | null = null;

    return this.pages.createWithExtras(
      principal,
      source,
      { space: input.space as string, parent: input.parent, title: sourceTitle, content_md: sourceContent },
      {
        pageId: newPageId,
        // After the target authorization and the create rate: attachments, the extra rate unit, the rewrite.
        deriveContent: async (target) => {
          plan = await this.copier.plan(principal, sourceContent, target);
          if (plan) {
            await this.rates.consume(principal, "creates", {
              source: source.source,
              hint: "Too many pages were created. Retry shortly.",
            });
          }
          return { title: sourceTitle, contentMd: plan ? plan.contentMd : sourceContent };
        },
        beforeTransaction: async () => {
          if (plan) await this.copier.copyObjects(principal.tenantId, newPageId, plan);
        },
        compensate: async () => {
          if (plan) await this.copier.removeCopied(principal.tenantId, newPageId, plan);
        },
        insideTransaction: async (tx, ctx) => {
          if (plan) {
            await this.copier.insertRows(tx, {
              tenantId: ctx.tenantId,
              targetPageId: ctx.pageId,
              plan,
              actorId: ctx.actorId,
              personalOwnerUserId: ctx.personalOwnerUserId,
            });
          }
          await this.repository.insertEvent(tx, {
            id: randomUUID(),
            tenantId: ctx.tenantId,
            pageId: ctx.pageId,
            type: "copied_from",
            actorId: ctx.actorId,
            source: source.source,
            toParentId: null,
            relatedPageId: sourcePageId,
            version: 1,
          });
          // AC-56: a copied page is marked for reindexing in the same transaction (its first session is
          // still open, so nothing else would mark it until that session closes).
          await markPageDirty(tx, { tenantId: ctx.tenantId, pageIds: [ctx.pageId] });
        },
      },
    );
  }
}
