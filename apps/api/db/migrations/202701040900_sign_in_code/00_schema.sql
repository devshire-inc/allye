-- 202701040900_sign_in_code / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-373 (D-85): auth_bridge_entry also holds one-time codes sent by mail (sign_in_code, confirm_code) and the counters
-- of their limits (code_limit). The rule only gets wider, so the build being replaced keeps working. No row is written.
-- Ids are a sha256 or a keyed hash, payloads are sealed by the application: no code, address or network address is readable.

-- Stops when the rule is another one than that of 202610260416_gated_access, also on a second run. A database made from
-- prisma/schema.prisma alone has no rule yet (Prisma cannot express it) and gets it here.
DO $$
DECLARE
  found text := (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c
                  WHERE c.conrelid = to_regclass('public.auth_bridge_entry') AND c.conname = 'auth_bridge_entry_kind_check'
                    AND c.contype = 'c');
BEGIN
  IF found <> 'CHECK ((kind = ANY (ARRAY[''link_invite''::text, ''link_signup''::text, ''link_recovery''::text, ''link_access''::text, ''mfa_ticket''::text, ''oauth_state''::text, ''oauth_code''::text, ''mail_cap''::text, ''mfa_lock''::text, ''social_intent''::text])))' THEN
    RAISE EXCEPTION 'sign_in_code precondition failed: auth_bridge_entry_kind_check is not the expected old rule: %', found;
  END IF;
END
$$;

ALTER TABLE public."auth_bridge_entry" DROP CONSTRAINT IF EXISTS "auth_bridge_entry_kind_check";
ALTER TABLE public."auth_bridge_entry" ADD CONSTRAINT "auth_bridge_entry_kind_check" CHECK (
  "kind" IN ('link_invite', 'link_signup', 'link_recovery', 'link_access', 'mfa_ticket', 'oauth_state', 'oauth_code',
             'mail_cap', 'mfa_lock', 'social_intent', 'sign_in_code', 'confirm_code', 'code_limit')
);
