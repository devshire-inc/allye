import { Injectable, OnModuleInit } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { PurgeContributor, PurgeContributorRegistry } from "../purge/purge-contributor.js";
import { assertKbKey, KbObjectStorage, kbObjectKey, KbStorageScope } from "./kb-object-storage.js";

interface CollectedObjects {
  scope: KbStorageScope;
  /** Keys read from the deleted rows. */
  recorded: string[];
  /** Keys derived from the row ids (a re-uploaded staging object, a copy whose row never became ready). */
  derived: string[];
}

const MAX_PENDING_PAGES = 5_000;

/**
 * `attachments` purge contributor (ALY-42 AC-24, AC-33). `purge` runs inside the purge transaction:
 * it deletes the `kb_attachments` rows of the pages (the NO ACTION foreign key would otherwise block
 * the page delete) and remembers the objects of exactly those rows. `afterCommit` deletes the objects
 * under the page prefix; a failure is logged and the purge stays committed (orphan-object note: the
 * ready and staging keys are derivable from the row ids, so a failed delete leaves unreferenced
 * objects under `kb/{tenant}/{page}/` that an operator sweep by prefix can remove).
 *
 * Keys collected per page are kept only until `afterCommit` of the same ids; a rolled back purge
 * replaces its entry on the next attempt, and the map is bounded.
 */
export class AttachmentsPurgeContributor implements PurgeContributor {
  readonly name = "attachments";
  private readonly collected = new Map<string, CollectedObjects>();

  constructor(private readonly storage: KbObjectStorage) {}

  async purge(tx: Prisma.TransactionClient, pageIds: readonly string[]): Promise<void> {
    if (pageIds.length === 0) return;
    const rows = await tx.$queryRaw<Array<{ id: string; tenant_id: string; page_id: string; staging_key: string | null; storage_key: string | null }>>(
      Prisma.sql`
        DELETE FROM kb_attachments WHERE page_id = ANY(${[...pageIds]}::text[])
        RETURNING id, tenant_id, page_id, staging_key, storage_key`,
    );
    const byPage = new Map<string, CollectedObjects>();
    for (const row of rows) {
      const scope = { tenantId: row.tenant_id, pageId: row.page_id };
      const entry = byPage.get(row.page_id) ?? { scope, recorded: [], derived: [] };
      for (const key of [row.storage_key, row.staging_key]) if (key && !entry.recorded.includes(key)) entry.recorded.push(key);
      try {
        for (const key of [kbObjectKey(scope, "staging", row.id), kbObjectKey(scope, "ready", row.id)]) {
          if (!entry.recorded.includes(key) && !entry.derived.includes(key)) entry.derived.push(key);
        }
      } catch {
        /* an id that cannot form a key has no derived object */
      }
      byPage.set(row.page_id, entry);
    }
    for (const id of pageIds) this.collected.delete(id);
    for (const [pageId, entry] of byPage) this.collected.set(pageId, entry);
    while (this.collected.size > MAX_PENDING_PAGES) {
      const oldest = this.collected.keys().next().value as string;
      this.collected.delete(oldest);
    }
  }

  async afterCommit(pageIds: readonly string[]): Promise<void> {
    for (const pageId of pageIds) {
      const entry = this.collected.get(pageId);
      if (!entry) continue;
      this.collected.delete(pageId);
      // Two separate calls: a recorded key that fails the prefix assertion (a corrupted row) must
      // not stop the derived keys, nor the other way round. Keys failing the assertion are skipped
      // and only their count is logged.
      for (const group of [entry.recorded, entry.derived]) {
        const valid = group.filter((key) => {
          try {
            assertKbKey(entry.scope, key);
            return true;
          } catch {
            return false;
          }
        });
        const skipped = group.length - valid.length;
        let failed = false;
        if (valid.length > 0) {
          try {
            await this.storage.remove(entry.scope, valid);
          } catch {
            failed = true;
          }
        }
        if (failed || skipped > 0) {
          try {
            LoggerService.logWarn("kb attachment objects left after purge", {
              service: "AttachmentsPurgeContributor",
              method: "afterCommit",
              data: { code: "ATTACHMENT_OBJECTS_ORPHANED", page_id: pageId, failed_objects: failed ? valid.length : 0, skipped_keys: skipped },
            });
          } catch {
            /* logging never changes the outcome */
          }
        }
      }
    }
  }
}

@Injectable()
export class KbAttachmentsPurgeRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: PurgeContributorRegistry,
    private readonly storage: KbObjectStorage,
  ) {}

  onModuleInit(): void {
    this.registry.register(new AttachmentsPurgeContributor(this.storage));
  }
}
