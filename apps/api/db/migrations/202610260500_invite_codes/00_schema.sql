-- 202610260500_invite_codes / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-247.1 (AC-12, BR-08, BR-15, D-63, D-106): two new tables, so the build being replaced never sees them; the only
-- existing tables referenced are users and waitlist_entries (foreign keys from the new tables, nothing altered).
-- Columns, indexes and foreign keys are the output of `prisma migrate diff` (drift gate); the named CHECK, row level
-- security and the revokes live only here and are ignored by the gate.
-- invite_codes.code is stored normalized (uppercase, no dashes). invite_invitations holds only an HMAC of the invitee
-- email, never the email; the lifetime count of an inviter is the number of its rows.
-- ON DELETE: deleting the inviter cascades both tables (their data goes with the account); deleting the invitee's
-- waitlist entry only nulls invite_codes.used_waitlist_id (the code stays consumed); invite_invitations references
-- only the inviter, so deleting an invitee never removes a counted invitation (BR-15).

DO $$
BEGIN
  IF to_regclass('public.invite_codes') IS NOT NULL OR to_regclass('public.invite_invitations') IS NOT NULL THEN
    RAISE EXCEPTION 'invite_codes drift guard: relation already exists';
  END IF;
END
$$;

-- CreateTable
CREATE TABLE public."invite_codes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "code" TEXT NOT NULL,
    "inviter_user_id" TEXT NOT NULL,
    "slot" SMALLINT NOT NULL,
    "used_at" TIMESTAMP(3),
    "used_waitlist_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "invite_codes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "invite_codes_slot_check" CHECK ("slot" BETWEEN 1 AND 3)
);

-- CreateTable
CREATE TABLE public."invite_invitations" (
    "inviter_user_id" TEXT NOT NULL,
    "invitee_email_hmac" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "invite_invitations_pkey" PRIMARY KEY ("inviter_user_id","invitee_email_hmac")
);

-- CreateIndex
CREATE UNIQUE INDEX "invite_codes_code_key" ON public."invite_codes"("code");

-- CreateIndex
CREATE INDEX "invite_codes_used_waitlist_id_idx" ON public."invite_codes"("used_waitlist_id");

-- CreateIndex
CREATE UNIQUE INDEX "invite_codes_inviter_user_id_slot_key" ON public."invite_codes"("inviter_user_id", "slot");

-- AddForeignKey
ALTER TABLE public."invite_codes" ADD CONSTRAINT "invite_codes_inviter_user_id_fkey" FOREIGN KEY ("inviter_user_id") REFERENCES public."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."invite_codes" ADD CONSTRAINT "invite_codes_used_waitlist_id_fkey" FOREIGN KEY ("used_waitlist_id") REFERENCES public."waitlist_entries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."invite_invitations" ADD CONSTRAINT "invite_invitations_inviter_user_id_fkey" FOREIGN KEY ("inviter_user_id") REFERENCES public."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE public."invite_codes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."invite_invitations" ENABLE ROW LEVEL SECURITY;

-- The API role bypasses it; no policy is created, so the Supabase client roles can neither read nor write.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public."invite_codes" FROM anon;
    REVOKE ALL ON TABLE public."invite_invitations" FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public."invite_codes" FROM authenticated;
    REVOKE ALL ON TABLE public."invite_invitations" FROM authenticated;
  END IF;
END
$$;
