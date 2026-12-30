-- 202610260416_gated_access / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-243.1 (BR-01, BR-04, D-52, D-101): the data model of the gated alpha access.
--   1. waitlist_entries: nullable / defaulted columns only (approval, expiry, claim, redeem, decision, access mail,
--      priority, hashed counters for the per-IP and per-domain limits) and a nullable user_id FK to users(id).
--   2. alpha_settings: the one-row table that holds the wave cap and the environment marker.
--   3. auth_bridge_entry: the kind CHECK is rewritten once to add link_access and social_intent.
-- Additive and backward compatible: the build being replaced neither reads nor writes any of it, and its own kinds
-- stay valid in the widened CHECK. No backfill. Columns, indexes and the FK are the output of `prisma migrate diff`
-- (drift gate); the named CHECKs, row level security and the revokes live only here and are ignored by the gate.
-- Dates are UTC timestamp(3), written by the application / operator functions from the database clock.
-- user_id is TEXT because users.id is TEXT. ip_hash and domain_hash are HMACs, never a plaintext IP or domain.

DO $$
BEGIN
  IF to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'gated_access precondition failed: public.users is missing';
  END IF;
  IF to_regclass('public.waitlist_entries') IS NULL THEN
    RAISE EXCEPTION 'gated_access precondition failed: public.waitlist_entries is missing';
  END IF;
  IF to_regclass('public.auth_bridge_entry') IS NULL THEN
    RAISE EXCEPTION 'gated_access precondition failed: public.auth_bridge_entry is missing';
  END IF;
  IF to_regclass('public.alpha_settings') IS NOT NULL THEN
    RAISE EXCEPTION 'gated_access drift guard: alpha_settings already exists';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns c
              WHERE c.table_schema = 'public' AND c.table_name = 'waitlist_entries'
                AND c.column_name IN ('approval_mode', 'approved_at', 'access_expires_at', 'claimed_at',
                                      'access_mail_sent_at', 'access_mail_count', 'decided_at', 'decided_by',
                                      'redeemed_at', 'user_id', 'priority', 'ip_hash', 'domain_hash')) THEN
    RAISE EXCEPTION 'gated_access drift guard: waitlist_entries already has one of the new columns';
  END IF;
END
$$;

-- AlterTable
ALTER TABLE public."waitlist_entries" ADD COLUMN     "access_expires_at" TIMESTAMP(3),
ADD COLUMN     "access_mail_count" SMALLINT NOT NULL DEFAULT 0,
ADD COLUMN     "access_mail_sent_at" TIMESTAMP(3),
ADD COLUMN     "approval_mode" TEXT,
ADD COLUMN     "approved_at" TIMESTAMP(3),
ADD COLUMN     "claimed_at" TIMESTAMP(3),
ADD COLUMN     "decided_at" TIMESTAMP(3),
ADD COLUMN     "decided_by" TEXT,
ADD COLUMN     "domain_hash" TEXT,
ADD COLUMN     "ip_hash" TEXT,
ADD COLUMN     "priority" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "redeemed_at" TIMESTAMP(3),
ADD COLUMN     "user_id" TEXT;

ALTER TABLE public."waitlist_entries" ADD CONSTRAINT "waitlist_entries_approval_mode_check" CHECK (
  "approval_mode" IS NULL OR "approval_mode" IN ('auto', 'manual', 'invite')
);

-- CreateTable
CREATE TABLE public."alpha_settings" (
    "singleton" BOOLEAN NOT NULL DEFAULT true,
    "wave_cap" INTEGER NOT NULL,
    "env_marker" TEXT NOT NULL DEFAULT '',

    CONSTRAINT "alpha_settings_pkey" PRIMARY KEY ("singleton"),
    CONSTRAINT "alpha_settings_singleton_check" CHECK ("singleton"),
    CONSTRAINT "alpha_settings_wave_cap_check" CHECK ("wave_cap" >= 0)
);

-- CreateIndex
CREATE INDEX "waitlist_entries_status_access_expires_at_idx" ON public."waitlist_entries"("status", "access_expires_at");

-- CreateIndex
CREATE INDEX "waitlist_entries_approval_mode_approved_at_idx" ON public."waitlist_entries"("approval_mode", "approved_at");

-- CreateIndex
CREATE INDEX "waitlist_entries_ip_hash_approved_at_idx" ON public."waitlist_entries"("ip_hash", "approved_at");

-- CreateIndex
CREATE INDEX "waitlist_entries_domain_hash_approved_at_idx" ON public."waitlist_entries"("domain_hash", "approved_at");

-- CreateIndex
CREATE INDEX "waitlist_entries_user_id_idx" ON public."waitlist_entries"("user_id");

-- AddForeignKey
ALTER TABLE public."waitlist_entries" ADD CONSTRAINT "waitlist_entries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES public."users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public."alpha_settings" ENABLE ROW LEVEL SECURITY;

-- The API role bypasses it; no policy is created, so the Supabase client roles can neither read nor write.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public."alpha_settings" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public."alpha_settings" FROM authenticated;
  END IF;
END
$$;

-- auth_bridge_entry.kind: the 8 current kinds plus link_access (the access link, user_id holds the waitlist entry id)
-- and social_intent (ALY-247). One step, so there is no window without a CHECK. The table is small and short lived.
ALTER TABLE public."auth_bridge_entry" DROP CONSTRAINT IF EXISTS "auth_bridge_entry_kind_check";
ALTER TABLE public."auth_bridge_entry" ADD CONSTRAINT "auth_bridge_entry_kind_check" CHECK (
  "kind" IN ('link_invite', 'link_signup', 'link_recovery', 'link_access', 'mfa_ticket', 'oauth_state', 'oauth_code',
             'mail_cap', 'mfa_lock', 'social_intent')
);
