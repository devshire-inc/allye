-- 202610260331_terms_acceptances / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-241.1 (AC-01, BR-01, BR-03, D-20, D-80): append-only evidence of which version of the Terms of Use and the
-- Privacy Policy a user accepted. New table only, so the build being replaced never sees it; no existing table is
-- touched, no backfill. Columns and indexes follow `prisma migrate diff` (drift gate); the named CHECK, row level
-- security and the revokes live only here.
-- id is TEXT like every other id (Prisma generates the uuid; no DB default). user_id is TEXT to match users.id.
-- tenant_id is a plain nullable column with no foreign key on purpose: the row is evidence about the user, and a
-- tenant removal must not be blocked by (or erase) it.

DO $$
BEGIN
  IF to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'terms_acceptances precondition failed: public.users is missing';
  END IF;
  IF to_regclass('public.terms_acceptances') IS NOT NULL THEN
    RAISE EXCEPTION 'terms_acceptances drift guard: relation already exists';
  END IF;
END
$$;

-- CreateTable
CREATE TABLE public."terms_acceptances" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "tenant_id" TEXT,
    "document_type" TEXT NOT NULL,
    "terms_version" TEXT NOT NULL,
    "accepted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ip_address" TEXT,
    "user_agent" TEXT,

    CONSTRAINT "terms_acceptances_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "terms_acceptances_document_type_check" CHECK ("document_type" IN ('terms', 'privacy')),
    CONSTRAINT "terms_acceptances_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES public."users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "terms_acceptances_user_id_document_type_terms_version_key" ON public."terms_acceptances"("user_id", "document_type", "terms_version");

-- CreateIndex
CREATE INDEX "terms_acceptances_user_id_idx" ON public."terms_acceptances"("user_id");

ALTER TABLE public."terms_acceptances" ENABLE ROW LEVEL SECURITY;

-- The API role bypasses it; no policy is created, so the Supabase client roles can neither read nor write.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public."terms_acceptances" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public."terms_acceptances" FROM authenticated;
  END IF;
END
$$;
