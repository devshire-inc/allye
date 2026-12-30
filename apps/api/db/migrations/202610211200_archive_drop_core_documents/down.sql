-- 202610211200_archive_drop_core_documents: manual rollback only, never run by CI (ALY-173 AC-07).
--
-- Restores public.core_documents and public.user_core_documents, with their rows, from
-- allye_ops.archived_core_documents and allye_ops.archived_user_core_documents. The archive is kept.
--
--   - Refuses (RAISE, nothing changed) when either table already exists or when an archive is missing.
--     A second run therefore refuses and changes nothing.
--   - Tables as the last Prisma schema defined them: primary keys, UNIQUE(name), UNIQUE(name, user_id),
--     the index on user_id, and the foreign key user_core_documents_user_id_fkey to users (same name,
--     ON DELETE RESTRICT ON UPDATE CASCADE) added NOT VALID, so rows of users that no longer exist are
--     restored instead of lost; the constraint still guards every later write.
--   - Same posture as the other public tables: row level security enabled with no policies, and
--     ALL revoked from PUBLIC, anon, authenticated and service_role (each role only when it exists).
--   - Order: restore these tables BEFORE calling the function recreated by
--     202610211210_drop_default_team_backfill_fn/down.sql. Through the runner (`rollback <id> --yes`, newest
--     folder first) that folder is rolled back first, then this one; its down.sql only prints a NOTICE.
-- The restored data does not make the drift gate green until the Prisma models CoreDocument and
-- UserCoreDocument return to prisma/schema.prisma.

DO $$
BEGIN
  IF to_regclass('public.core_documents') IS NOT NULL OR to_regclass('public.user_core_documents') IS NOT NULL THEN
    RAISE EXCEPTION 'archive_drop_core_documents down refused: public.core_documents or public.user_core_documents already exists';
  END IF;
  IF to_regclass('allye_ops.archived_core_documents') IS NULL OR to_regclass('allye_ops.archived_user_core_documents') IS NULL THEN
    RAISE EXCEPTION 'archive_drop_core_documents down refused: allye_ops.archived_core_documents or allye_ops.archived_user_core_documents is missing';
  END IF;
END
$$;

CREATE TABLE public."core_documents" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "version" TEXT NOT NULL DEFAULT '1.0',
    "metadata" TEXT NOT NULL DEFAULT '',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "core_documents_pkey" PRIMARY KEY ("id")
);

CREATE TABLE public."user_core_documents" (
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

INSERT INTO public."core_documents" ("id", "name", "content", "version", "metadata", "created_at", "updated_at")
SELECT "id", "name", "content", "version", "metadata", "created_at", "updated_at"
  FROM allye_ops.archived_core_documents;

INSERT INTO public."user_core_documents" ("id", "user_id", "mode_id", "name", "content", "metadata", "is_default", "version", "created_at", "updated_at")
SELECT "id", "user_id", "mode_id", "name", "content", "metadata", "is_default", "version", "created_at", "updated_at"
  FROM allye_ops.archived_user_core_documents;

CREATE UNIQUE INDEX "core_documents_name_key" ON public."core_documents"("name");

CREATE UNIQUE INDEX "user_core_documents_name_user_id_key" ON public."user_core_documents"("name", "user_id");

CREATE INDEX "user_core_documents_user_id_idx" ON public."user_core_documents"("user_id");

ALTER TABLE public."user_core_documents"
  ADD CONSTRAINT "user_core_documents_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES public."users"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

ALTER TABLE public."core_documents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."user_core_documents" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public."core_documents", public."user_core_documents" FROM PUBLIC;
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE public."core_documents", public."user_core_documents" FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
