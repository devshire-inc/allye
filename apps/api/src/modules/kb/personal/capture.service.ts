import { Injectable } from "@nestjs/common";
import type { KbCreateResult } from "../kb.contract.js";
import type { SourceContext } from "../context/source-context.js";
import { KbPagesRepository } from "../pages/kb-pages.repository.js";
import { KbPagesService } from "../pages/kb-pages.service.js";
import type { KbEnsureParentContext } from "../pages/kb-pages.service.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";
import { KB_PERSONAL_SPACE_KEY } from "../spaces/kb-spaces.service.js";
import { kbNotFound } from "../kb.errors.js";

/** Fixed title of the Inbox page (the slug follows from it: `inbox`). */
export const KB_INBOX_TITLE = "Inbox";

export interface CaptureInput {
  title?: unknown;
  content_md?: unknown;
}

const FULL_INBOX_HINT = "The Inbox is full. File notes out of the Inbox into a space, then capture again.";

/**
 * Quick capture into the owner's personal Inbox (ALY-42 AC-59, D-123). The note is created through the
 * normal create path (`KbPagesService.createWithExtras`), so authorization (the caller must be an active
 * member who owns a non-orphaned personal space: an orphaned one is `KB_NOT_FOUND` like every route,
 * BR-15), the `creates` rate, the content guard, links of the final text, caps and the save hooks are
 * exactly those of a create under `~me`.
 *
 * Inbox: `kb_spaces.inbox_page_id`. It is resolved UNDER the space-tree lock inside the create
 * transaction (`ensureParent`): the personal space itself is ensured with ON CONFLICT DO NOTHING, an
 * existing live Inbox is reused, and a missing, trashed or purged one (the purge trigger nulls the
 * reference) is created as a root page titled `Inbox` through the same page writer (caps, `created`
 * event, hooks) and referenced with a compare-and-set. Concurrent captures serialize on the space lock,
 * so exactly one Inbox exists. The Inbox keeps the normal children cap: a full Inbox answers
 * `KB_LIMIT_EXCEEDED` `children_per_parent` telling to file notes out of it.
 *
 * Not delegated to the MCP (AC-36); note templates are client side (D-123).
 */
@Injectable()
export class KbCaptureService {
  constructor(
    private readonly pages: KbPagesService,
    private readonly repository: KbPagesRepository,
  ) {}

  async capture(principal: KbPrincipal, source: SourceContext, input: CaptureInput): Promise<KbCreateResult> {
    if (!principal.active) throw kbNotFound();
    const tenantId = principal.tenantId;
    return this.pages.createWithExtras(
      principal,
      source,
      {
        space: KB_PERSONAL_SPACE_KEY,
        title: typeof input.title === "string" ? input.title : "",
        content_md: typeof input.content_md === "string" ? input.content_md : "",
      },
      {
        childrenLimitHint: FULL_INBOX_HINT,
        ensureParent: async (tx, ctx: KbEnsureParentContext) => {
          if (ctx.space.descriptor.kind !== "personal") throw kbNotFound();
          const current = await this.repository.findInboxPageId(tx, tenantId, ctx.space.id);
          if (current !== null) {
            const row = await this.repository.findPageRow(tx, tenantId, current);
            if (row && row.spaceId === ctx.space.id && row.deletedAt === null) return current;
          }
          const inbox = await ctx.createPage({ title: KB_INBOX_TITLE, contentMd: "", parentId: null });
          await this.repository.setInboxPageId(tx, { tenantId, spaceId: ctx.space.id, expected: current, pageId: inbox.id });
          return inbox.id;
        },
      },
    );
  }
}
