-- 202610260333_waitlist_entries / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-237.2 (AC-09, D-46): the public waitlist table. One new table, so the build being replaced never sees it;
-- no existing table is touched, no backfill. Pre-account data: no tenant_id, no foreign key.
-- Columns and indexes are the output of `prisma migrate diff` for WaitlistEntry (drift gate); the named CHECKs,
-- row level security and the revokes live only here and are ignored by the gate.
-- email is the delivered address as typed (normalized); identity_key is the canonical key (unique). The client IP is
-- never stored.

DO $$
BEGIN
  IF to_regclass('public.waitlist_entries') IS NOT NULL THEN
    RAISE EXCEPTION 'waitlist_entries drift guard: relation already exists';
  END IF;
END
$$;

-- CreateTable
CREATE TABLE public."waitlist_entries" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "email" TEXT NOT NULL,
    "identity_key" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "source" TEXT NOT NULL DEFAULT 'waitlist',
    "waitlist_mail_sent_at" TIMESTAMP(3),
    "waitlist_mail_count" SMALLINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "waitlist_entries_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "waitlist_entries_status_check" CHECK (
      "status" IN ('pending', 'approved', 'redeeming', 'rejected', 'redeemed')
    ),
    CONSTRAINT "waitlist_entries_source_check" CHECK (
      "source" IN ('waitlist', 'social', 'invite')
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "waitlist_entries_identity_key_key" ON public."waitlist_entries"("identity_key");

-- CreateIndex
CREATE INDEX "waitlist_entries_status_created_at_idx" ON public."waitlist_entries"("status", "created_at");

ALTER TABLE public."waitlist_entries" ENABLE ROW LEVEL SECURITY;

-- The API role bypasses it; no policy is created, so the Supabase client roles can neither read nor write.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public."waitlist_entries" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public."waitlist_entries" FROM authenticated;
  END IF;
END
$$;
