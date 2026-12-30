import type { PoolClient } from 'pg';

/**
 * ALY-173 D-02: test fixture ONLY. public.core_documents and public.user_core_documents are no longer
 * in prisma/schema.prisma, so a database built from it has neither table, but the migration specs of
 * the folders that read them (kb_core_documents_text, kb_core_documents_mcp_modules,
 * team_follows_project, archive_drop_core_documents) still need them. This DDL recreates both exactly as
 * the last Prisma schema defined them. It lives under src/test, never under db/migrations and never in
 * the runner glob, so the drift gate (scripts/db/lib/check.cjs) runs with no legacy step and the tables
 * never come back in a real database. Enforced by
 * src/test/unit/architecture/legacy-fixture-not-a-migration.spec.ts.
 *
 * It is meant to run inside a transaction opened by withMigrationSpecTransaction (the shared advisory
 * lock, migration-spec-lock.ts), which the specs always roll back, so no table outlives the test.
 */
export const LEGACY_CORE_DOCUMENTS_DDL = `
CREATE TABLE IF NOT EXISTS public."core_documents" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "version" TEXT NOT NULL DEFAULT '1.0',
    "metadata" TEXT NOT NULL DEFAULT '',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "core_documents_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "core_documents_name_key" ON public."core_documents"("name");

CREATE TABLE IF NOT EXISTS public."user_core_documents" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "mode_id" TEXT,
    "name" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "metadata" TEXT NOT NULL DEFAULT '',
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "version" TEXT NOT NULL DEFAULT '1',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_core_documents_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "user_core_documents_user_id_idx" ON public."user_core_documents"("user_id");

CREATE UNIQUE INDEX IF NOT EXISTS "user_core_documents_name_user_id_key" ON public."user_core_documents"("name", "user_id");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_core_documents_user_id_fkey'
                  AND conrelid = 'public.user_core_documents'::regclass) THEN
    ALTER TABLE public."user_core_documents"
      ADD CONSTRAINT "user_core_documents_user_id_fkey"
      FOREIGN KEY ("user_id") REFERENCES public."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END
$$;
`;

/** Creates both legacy tables when missing (idempotent); a no-op on a database that still has them. */
export async function ensureLegacyCoreDocumentTables(client: Pick<PoolClient, 'query'>): Promise<void> {
  await client.query(LEGACY_CORE_DOCUMENTS_DDL);
}

/** Drops both legacy tables when present, so a case can start from a database without them. */
export async function dropLegacyCoreDocumentTables(client: Pick<PoolClient, 'query'>): Promise<void> {
  await client.query('DROP TABLE IF EXISTS public."user_core_documents", public."core_documents" RESTRICT');
}
