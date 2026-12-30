-- 202610260500_invite_codes: runs after the folder's pre file, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog reads plus behavior probes (rolled back): columns, slot CHECK, unique keys, FK
-- actions, RLS on with no policy, no privilege for anon/authenticated (when the role exists).
DO $$
DECLARE
  codes oid := to_regclass('public.invite_codes');
  inv oid := to_regclass('public.invite_invitations');
  leftover text;
  t oid;
BEGIN
  IF codes IS NULL OR inv IS NULL THEN
    RAISE EXCEPTION 'invite_codes verify: invite_codes or invite_invitations is missing';
  END IF;

  SELECT string_agg(e.tbl || '.' || e.name, ', ') INTO leftover
    FROM (VALUES
            ('invite_codes', 'id', 'uuid', true),
            ('invite_codes', 'code', 'text', true),
            ('invite_codes', 'inviter_user_id', 'text', true),
            ('invite_codes', 'slot', 'smallint', true),
            ('invite_codes', 'used_at', 'timestamp without time zone', false),
            ('invite_codes', 'used_waitlist_id', 'uuid', false),
            ('invite_codes', 'created_at', 'timestamp without time zone', true),
            ('invite_invitations', 'inviter_user_id', 'text', true),
            ('invite_invitations', 'invitee_email_hmac', 'text', true),
            ('invite_invitations', 'created_at', 'timestamp without time zone', true)) AS e(tbl, name, typ, required)
   WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
                      WHERE c.table_schema = 'public' AND c.table_name = e.tbl
                        AND c.column_name = e.name AND c.data_type = e.typ
                        AND (c.is_nullable = 'NO') = e.required);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'invite_codes verify: missing or mistyped columns: %', leftover;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = codes AND c.contype = 'p')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = inv AND c.contype = 'p') THEN
    RAISE EXCEPTION 'invite_codes verify: a primary key is missing';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = codes AND c.conname = 'invite_codes_slot_check'
                  AND c.contype = 'c' AND c.convalidated) THEN
    RAISE EXCEPTION 'invite_codes verify: invite_codes_slot_check is missing or not validated';
  END IF;

  SELECT string_agg(e.name, ', ') INTO leftover
    FROM (VALUES ('invite_codes_code_key'), ('invite_codes_inviter_user_id_slot_key')) AS e(name)
   WHERE NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                      WHERE i.indrelid = codes AND ic.relname = e.name AND i.indisunique AND i.indisvalid);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'invite_codes verify: unique indexes missing or invalid: %', leftover;
  END IF;

  -- FK delete actions: inviter CASCADE (confdeltype 'c'), used_waitlist SET NULL ('n')
  SELECT string_agg(e.name, ', ') INTO leftover
    FROM (VALUES ('invite_codes_inviter_user_id_fkey', 'c'), ('invite_codes_used_waitlist_id_fkey', 'n'),
                 ('invite_invitations_inviter_user_id_fkey', 'c')) AS e(name, act)
   WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c
                      WHERE c.conname = e.name AND c.contype = 'f' AND c.confdeltype = e.act AND c.convalidated);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'invite_codes verify: foreign keys missing or with the wrong ON DELETE: %', leftover;
  END IF;

  -- the counter must reference only the inviter (never the invitee)
  IF (SELECT count(*) FROM pg_constraint c WHERE c.conrelid = inv AND c.contype = 'f') <> 1 THEN
    RAISE EXCEPTION 'invite_codes verify: invite_invitations must have exactly one foreign key (the inviter)';
  END IF;

  FOREACH t IN ARRAY ARRAY[codes, inv] LOOP
    IF NOT coalesce((SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = t), false) THEN
      RAISE EXCEPTION 'invite_codes verify: RLS is off on %', t::regclass;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = t) THEN
      RAISE EXCEPTION 'invite_codes verify: a policy exists on %; it must have none', t::regclass;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles r
                WHERE r.rolname IN ('anon', 'authenticated')
                  AND (has_table_privilege(r.oid, t, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                       OR has_any_column_privilege(r.oid, t, 'SELECT, INSERT, UPDATE, REFERENCES'))) THEN
      RAISE EXCEPTION 'invite_codes verify: anon or authenticated holds a privilege on %', t::regclass;
    END IF;
  END LOOP;
END
$$;
