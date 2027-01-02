-- 202701100910_passkeys: runs after the folder's pre file, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog reads only.
DO $$
DECLARE
  target constant text := 'public.passkeys';
  found text := (SELECT string_agg(column_name || ' ' || data_type || ' ' || is_nullable, ', ' ORDER BY ordinal_position)
                   FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'passkeys');
  kinds text := (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c
                  WHERE c.conrelid = to_regclass('public.auth_bridge_entry') AND c.conname = 'auth_bridge_entry_kind_check'
                    AND c.contype = 'c' AND c.convalidated);
BEGIN
  IF kinds IS DISTINCT FROM 'CHECK ((kind = ANY (ARRAY[''link_invite''::text, ''link_signup''::text, ''link_recovery''::text, ''link_access''::text, ''mfa_ticket''::text, ''oauth_state''::text, ''oauth_code''::text, ''mail_cap''::text, ''mfa_lock''::text, ''social_intent''::text, ''sign_in_code''::text, ''confirm_code''::text, ''code_limit''::text, ''passkey_challenge''::text])))' THEN
    RAISE EXCEPTION 'passkeys verify: auth_bridge_entry_kind_check does not name exactly the 14 kinds: %', coalesce(kinds, 'missing or not validated');
  END IF;
  IF found IS DISTINCT FROM 'id text NO, user_id text NO, rp_id text NO, credential_id text NO, public_key bytea NO, counter bigint NO, '
    || 'transports ARRAY YES, device_type text NO, backed_up boolean NO, name text NO, created_at timestamp without time zone NO, '
    || 'last_used_at timestamp without time zone YES' THEN
    RAISE EXCEPTION 'passkeys verify: the table is missing or has another shape: %', coalesce(found, 'missing');
  END IF;
  IF (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = target::regclass AND contype = 'f' AND convalidated)
     IS DISTINCT FROM 'FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE' THEN
    RAISE EXCEPTION 'passkeys verify: a passkey does not go with its person';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
                  WHERE i.indrelid = target::regclass AND i.indisunique AND i.indisvalid AND i.indnatts = 1 AND i.indpred IS NULL
                    AND a.attname = 'credential_id') THEN
    RAISE EXCEPTION 'passkeys verify: credential_id is not unique';
  END IF;
  IF to_regclass('public.passkeys_user_id_rp_id_idx') IS NULL THEN
    RAISE EXCEPTION 'passkeys verify: the index on user_id and rp_id is missing';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = target::regclass)
     OR EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'passkeys') THEN
    RAISE EXCEPTION 'passkeys verify: the table must have row level security and no policy';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles r
              WHERE r.rolname IN ('anon', 'authenticated')
                AND has_table_privilege(r.oid, target, 'SELECT, INSERT, UPDATE, DELETE')) THEN
    RAISE EXCEPTION 'passkeys verify: the table is reachable by a PostgREST role';
  END IF;
END
$$;
