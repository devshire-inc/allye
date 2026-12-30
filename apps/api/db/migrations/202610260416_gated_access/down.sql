-- 202610260416_gated_access: manual rollback only, never run by CI. Dry run on HML first, and only after the app was
-- rolled back to a build that does not use gated access and the operator script is no longer in use.
-- Loses the cap row and every approval, claim and decision recorded on waitlist_entries (entries and emails stay);
-- take a backup first if the decisions must be kept. Open access links are deleted first, then the CHECK is
-- restored to the 8 kinds that existed before this migration.
DROP FUNCTION IF EXISTS public.waitlist_decide(uuid[], text);
DROP FUNCTION IF EXISTS public.waitlist_list(integer);
DROP FUNCTION IF EXISTS public.waitlist_counts();
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'waitlist_operator') THEN
    REVOKE USAGE ON SCHEMA public FROM waitlist_operator;
    -- fails loudly if a login user is still a member or the role owns something: resolve by hand
    DROP ROLE waitlist_operator;
  END IF;
END
$$;

DROP TABLE IF EXISTS public."alpha_settings";

ALTER TABLE public."waitlist_entries" DROP CONSTRAINT IF EXISTS "waitlist_entries_user_id_fkey";
DROP INDEX IF EXISTS public."waitlist_entries_status_access_expires_at_idx";
DROP INDEX IF EXISTS public."waitlist_entries_approval_mode_approved_at_idx";
DROP INDEX IF EXISTS public."waitlist_entries_ip_hash_approved_at_idx";
DROP INDEX IF EXISTS public."waitlist_entries_domain_hash_approved_at_idx";
DROP INDEX IF EXISTS public."waitlist_entries_user_id_idx";
ALTER TABLE public."waitlist_entries" DROP CONSTRAINT IF EXISTS "waitlist_entries_approval_mode_check";
ALTER TABLE public."waitlist_entries"
  DROP COLUMN IF EXISTS "access_expires_at",
  DROP COLUMN IF EXISTS "access_mail_count",
  DROP COLUMN IF EXISTS "access_mail_sent_at",
  DROP COLUMN IF EXISTS "approval_mode",
  DROP COLUMN IF EXISTS "approved_at",
  DROP COLUMN IF EXISTS "claimed_at",
  DROP COLUMN IF EXISTS "decided_at",
  DROP COLUMN IF EXISTS "decided_by",
  DROP COLUMN IF EXISTS "domain_hash",
  DROP COLUMN IF EXISTS "ip_hash",
  DROP COLUMN IF EXISTS "priority",
  DROP COLUMN IF EXISTS "redeemed_at",
  DROP COLUMN IF EXISTS "user_id";

-- the new kinds must be gone before the narrower CHECK can be added
DELETE FROM public."auth_bridge_entry" WHERE "kind" IN ('link_access', 'social_intent');
ALTER TABLE public."auth_bridge_entry" DROP CONSTRAINT IF EXISTS "auth_bridge_entry_kind_check";
ALTER TABLE public."auth_bridge_entry" ADD CONSTRAINT "auth_bridge_entry_kind_check" CHECK (
  "kind" IN ('link_invite', 'link_signup', 'link_recovery', 'mfa_ticket', 'oauth_state', 'oauth_code', 'mail_cap', 'mfa_lock')
);
