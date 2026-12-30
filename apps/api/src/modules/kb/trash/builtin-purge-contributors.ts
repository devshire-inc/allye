import { Injectable, OnModuleInit } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PurgeContributor, PurgeContributorRegistry } from "../purge/purge-contributor.js";

/**
 * Contributors of the tables that exist today (ALY-42 AC-24): versions, revision log, links,
 * chunks and the migration report's page reference. Each deletes only its own rows for exactly the given page ids and is idempotent. The
 * database cascade would remove the same rows with the page; the explicit statements keep the
 * purge independent of a `db push` database that lacks the foreign keys, and make every kind of
 * data a named, testable step. They run inside the purge transaction, which sets `kb.purge = 'on'`
 * (transaction local) so the version delete guard accepts them.
 *
 * Attachment rows and objects: `attachments/attachments-purge.contributor.ts` registers its own contributor
 * (rows first inside the purge transaction, the storage objects in `afterCommit`), so pages with
 * attachments purge like any other page.
 * Events are kept on purpose (no foreign key, audit and caps outlive the page).
 */
export function builtinPurgeContributors(): PurgeContributor[] {
  const byPage = (table: Prisma.Sql, column: Prisma.Sql) => async (tx: Prisma.TransactionClient, pageIds: readonly string[]) => {
    if (pageIds.length === 0) return;
    await tx.$executeRaw(Prisma.sql`DELETE FROM ${table} WHERE ${column} = ANY(${[...pageIds]}::text[])`);
  };
  return [
    { name: "versions", purge: byPage(Prisma.raw('"kb_page_versions"'), Prisma.raw('"page_id"')) },
    { name: "revisions", purge: byPage(Prisma.raw('"kb_page_revisions"'), Prisma.raw('"page_id"')) },
    {
      name: "links",
      purge: async (tx, pageIds) => {
        if (pageIds.length === 0) return;
        await tx.$executeRaw(Prisma.sql`
          DELETE FROM "kb_links"
           WHERE "source_page_id" = ANY(${[...pageIds]}::text[]) OR "target_page_id" = ANY(${[...pageIds]}::text[])`);
      },
    },
    { name: "chunks", purge: byPage(Prisma.raw('"kb_chunks"'), Prisma.raw('"page_id"')) },
    {
      // `kb_migration_items.page_id` is a NO ACTION reference: cleared here so the purge does not depend on the
      // BEFORE DELETE trigger of the kb_core migration (the row is the migration report, it stays).
      name: "migration-refs",
      purge: async (tx, pageIds) => {
        if (pageIds.length === 0) return;
        await tx.$executeRaw(Prisma.sql`
          UPDATE "kb_migration_items" SET "page_id" = NULL WHERE "page_id" = ANY(${[...pageIds]}::text[])`);
      },
    },
  ];
}

@Injectable()
export class KbBuiltinPurgeContributors implements OnModuleInit {
  constructor(private readonly registry: PurgeContributorRegistry) {}

  onModuleInit(): void {
    for (const contributor of builtinPurgeContributors()) this.registry.register(contributor);
  }
}
