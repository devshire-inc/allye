import { Injectable, OnModuleInit } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { kbInvalidContent } from "../kb.errors.js";
import { KbSaveEvent, KbSaveHook, KbSaveHookRegistry, KbSaveKind } from "../pages/save-hooks.js";

/** Kinds that legitimately touch a trashed page: a redaction (history of trashed pages) and the restore itself. */
const EXEMPT_KINDS: ReadonlySet<KbSaveKind> = new Set<KbSaveKind>(["redact", "untrash"]);

/**
 * `trashed-guard` save hook (ALY-42 D-121, AC-22): backstop INSIDE the write transaction, after the
 * page row was written. The services already refuse a trashed page before they write (`page.trashed`);
 * this hook closes the window of a delete that commits between the service check and the page lock
 * and any later write path that forgets the check. Throwing aborts the save (the caller's
 * transaction rolls back). One indexed primary-key read per hook call.
 */
export class KbTrashedGuardHook implements KbSaveHook {
  readonly name = "trashed-guard";

  async run(tx: Prisma.TransactionClient, event: KbSaveEvent): Promise<void> {
    if (EXEMPT_KINDS.has(event.kind)) return;
    const rows = await tx.$queryRaw<Array<{ deleted_at: Date | null }>>(Prisma.sql`
      SELECT deleted_at FROM kb_pages WHERE tenant_id = ${event.tenantId} AND id = ${event.pageId}`);
    if (rows[0] && rows[0].deleted_at !== null) {
      throw kbInvalidContent("page.trashed", "The page is in the trash; restore it first.");
    }
  }
}

/** Registers the guard before the registry seals at application bootstrap. */
@Injectable()
export class KbTrashedGuardRegistrar implements OnModuleInit {
  constructor(private readonly hooks: KbSaveHookRegistry) {}

  onModuleInit(): void {
    this.hooks.register(new KbTrashedGuardHook());
  }
}
