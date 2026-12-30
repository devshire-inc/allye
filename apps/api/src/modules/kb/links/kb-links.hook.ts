import { Injectable, OnModuleInit } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { KbSaveEvent, KbSaveHook, KbSaveHookRegistry, KbSaveKind } from "../pages/save-hooks.js";
import { KbLinksRepository } from "./kb-links.repository.js";

/**
 * A content-carrying save event reached the `links` hook without link targets: a write path forgot
 * `KbLinkTargetsService.prepare` (programming error). Typed so it can be asserted and alerted on;
 * it fails the save (nothing is written with stale link rows).
 */
export class KbLinksTargetsMissingError extends Error {
  constructor(readonly kind: KbSaveKind) {
    super(`kb links hook: a "${kind}" save event carries no link targets`);
    this.name = "KbLinksTargetsMissingError";
  }
}

/** Kinds that change no content: the link rows of the page stay as they are. */
const CONTENT_FREE_KINDS: ReadonlySet<KbSaveKind> = new Set<KbSaveKind>(["move", "rename", "untrash"]);

/**
 * `links` save hook (ALY-42 AC-28, AC-53, D-17, D-121): recomputes the link rows of the saved page
 * INSIDE the write transaction, from the targets the service resolved before it (`event.links`).
 *
 *  - Content kinds (`create`, `save`, `section`, `restore`, `redact`, `copy`, `migration`): a diff,
 *    idempotent, at most three set-based statements whatever the number of targets, tenant scoped,
 *    no pool call, no parsing, no per-target query. Rows no longer wanted are deleted ONLY when the
 *    author can read their target; rows with an unreadable, other-team or trashed target are kept
 *    (never created by this author's text, so never this author's to remove). A save event of these
 *    kinds WITHOUT `links` fails the save with `KbLinksTargetsMissingError`.
 *  - OBLIGATION for the redaction slice (ALY-42.20, ALY-42.16): a redaction that rewrites the current
 *    content is a `redact` content kind. It must run `KbLinkTargetsService.prepare` on the redacted
 *    text OUTSIDE its lock and pass the result as `links`; the hook throws otherwise.
 *  - `move` and `rename`: links are stored by page UUID, so a new parent or title changes nothing.
 *  - `untrash`: ZERO statements. Trashing a page deletes no link row (only the purge does, through
 *    its `links` contributor), a trashed page cannot be saved, and a save never deletes the rows of
 *    a trashed target (unreadable at write time, kept), so the rows of a restored page and the
 *    inbound rows of a restored target are all still there; both ends are filtered by liveness at read
 *    time (`deleted_at IS NULL`), so links reappear with the pages without any re-save. A restore of up to 10,000 pages under
 *    the space lock therefore costs this hook nothing, and no batch entry point is needed. Trade-off:
 *    a page whose content has links but that was never saved after this hook shipped gets its rows at
 *    its next save, not at restore.
 *  - An unresolved target never reaches the hook (the service drops it); a target that disappeared
 *    between resolution and write (purged, trashed) is skipped by the insert, never an error.
 */
export class KbLinksHook implements KbSaveHook {
  readonly name = "links";

  constructor(private readonly repository: Pick<KbLinksRepository, "replaceLinks">) {}

  async run(tx: Prisma.TransactionClient, event: KbSaveEvent): Promise<void> {
    if (CONTENT_FREE_KINDS.has(event.kind)) return;
    if (event.links === undefined) {
      throw new KbLinksTargetsMissingError(event.kind);
    }
    await this.repository.replaceLinks(tx, {
      tenantId: event.tenantId,
      sourcePageId: event.pageId,
      pageIds: event.links.pageIds,
      specIds: event.links.specIds,
      author: event.links.author,
    });
  }
}

/** Registers the hook (after `trashed-guard`, provider order) before the registry seals at bootstrap. */
@Injectable()
export class KbLinksHookRegistrar implements OnModuleInit {
  constructor(
    private readonly hooks: KbSaveHookRegistry,
    private readonly repository: KbLinksRepository,
  ) {}

  onModuleInit(): void {
    this.hooks.register(new KbLinksHook(this.repository));
  }
}
