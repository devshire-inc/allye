-- 202610250900_auth_bridge_entry / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-225.2 (AC-17, AC-21, BR-02, BR-11, BR-14, D-03, D-10, NFR-03): the auth bridge store. One new table that
-- holds hashed link tokens, MFA tickets, OAuth state and code records, mail-cap counters and MFA-lock counters.
-- New table only, so the build being replaced never sees it; no existing table is touched, no backfill.
-- Columns and indexes are the output of `prisma migrate diff` for auth_bridge_entry (drift gate); what Prisma
-- cannot express lives only here and is ignored by the gate: the named CHECKs, row level security and the
-- revokes. On the CI test database (prisma db push) src/test/integration/auth-bridge/auth-bridge-apply.cjs
-- applies those three from this file.
-- id is a sha256 hex of a secret, a random ticket id, or an HMAC key; never a plaintext secret.
-- payload is sealed by the application (EncryptionService), never plaintext.
-- No DB default on the timestamps: the application statements give them from the database clock.
-- Retention: rows are deleted on consume and lazily on insert (no sweeper); the longest row life is 24 hours.

DO $$
BEGIN
  IF to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'auth_bridge_entry precondition failed: public.users is missing';
  END IF;
  IF to_regclass('public.auth_bridge_entry') IS NOT NULL THEN
    RAISE EXCEPTION 'auth_bridge_entry drift guard: relation already exists';
  END IF;
END
$$;

-- CreateTable
CREATE TABLE public."auth_bridge_entry" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "user_id" UUID,
    "payload" BYTEA,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "auth_bridge_entry_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "auth_bridge_entry_kind_check" CHECK (
      "kind" IN ('link_invite', 'link_signup', 'link_recovery', 'mfa_ticket', 'oauth_state', 'oauth_code', 'mail_cap', 'mfa_lock')
    ),
    CONSTRAINT "auth_bridge_entry_attempts_check" CHECK ("attempts" >= 0)
);

-- CreateIndex
CREATE INDEX "auth_bridge_entry_expires_at_idx" ON public."auth_bridge_entry"("expires_at");

-- CreateIndex
CREATE INDEX "auth_bridge_entry_user_id_kind_idx" ON public."auth_bridge_entry"("user_id", "kind");

ALTER TABLE public."auth_bridge_entry" ENABLE ROW LEVEL SECURITY;

-- The API role bypasses it; no policy is created, so the Supabase client roles can neither read nor write.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public."auth_bridge_entry" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public."auth_bridge_entry" FROM authenticated;
  END IF;
END
$$;
