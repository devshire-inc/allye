-- 202701040900_sign_in_code: runs after the folder's pre file, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog read only: the rule is validated and names exactly the 13 kinds.
DO $$
DECLARE
  found text := (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c
                  WHERE c.conrelid = to_regclass('public.auth_bridge_entry') AND c.conname = 'auth_bridge_entry_kind_check'
                    AND c.contype = 'c' AND c.convalidated);
BEGIN
  IF found IS DISTINCT FROM 'CHECK ((kind = ANY (ARRAY[''link_invite''::text, ''link_signup''::text, ''link_recovery''::text, ''link_access''::text, ''mfa_ticket''::text, ''oauth_state''::text, ''oauth_code''::text, ''mail_cap''::text, ''mfa_lock''::text, ''social_intent''::text, ''sign_in_code''::text, ''confirm_code''::text, ''code_limit''::text])))' THEN
    RAISE EXCEPTION 'sign_in_code verify: auth_bridge_entry_kind_check does not name exactly the 13 kinds: %', coalesce(found, 'missing or not validated');
  END IF;
END
$$;
