-- 202611031701_live_request_options: runs after the folder's pre file, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog reads only: the new columns with type, nullability and default, and every new CHECK by
-- name, validated and with the fragments of its definition.
DO $$
DECLARE
  leftover text;
  def text;
  validated boolean;
  col_default text;
  expected record;
BEGIN
  SELECT string_agg(e.tbl || '.' || e.col, ', ') INTO leftover
    FROM (VALUES
                 ('live_requests', 'options', 'jsonb', 'YES'),
                 ('live_requests', 'options_partial', 'boolean', 'NO'),
                 ('live_request_audit', 'option_id', 'character varying', 'YES'),
                 ('live_request_audit', 'option_scope', 'character varying', 'YES'),
                 ('live_request_audit', 'auth_time', 'bigint', 'YES')) AS e(tbl, col, typ, nullable)
   WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns c
                      WHERE c.table_schema = 'public' AND c.table_name = e.tbl AND c.column_name = e.col
                        AND c.data_type = e.typ AND c.is_nullable = e.nullable);
  IF leftover IS NOT NULL THEN
    RAISE EXCEPTION 'live_request_options verify: missing or mistyped columns: %', leftover;
  END IF;

  SELECT column_default INTO col_default FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'live_requests' AND column_name = 'options_partial';
  IF col_default IS DISTINCT FROM 'false' THEN
    RAISE EXCEPTION 'live_request_options verify: live_requests.options_partial default is %, expected false', col_default;
  END IF;

  IF (SELECT character_maximum_length FROM information_schema.columns WHERE table_schema = 'public'
         AND table_name = 'live_request_audit' AND column_name = 'option_id') IS DISTINCT FROM 32
     OR (SELECT character_maximum_length FROM information_schema.columns WHERE table_schema = 'public'
         AND table_name = 'live_request_audit' AND column_name = 'option_scope') IS DISTINCT FROM 16 THEN
    RAISE EXCEPTION 'live_request_options verify: option_id must be varchar(32) and option_scope varchar(16)';
  END IF;

  FOR expected IN
    SELECT * FROM (VALUES
      ('live_requests', 'live_requests_options_check', 'jsonb_typeof|array'),
      ('live_request_audit', 'live_request_audit_option_id_check', 'allow_once|allow_edits_session|allow_session|allow_folder|allow_always|switch_auto|deny'),
      ('live_request_audit', 'live_request_audit_option_scope_check', 'once|session|folder|persistent|mode'),
      ('live_request_audit', 'live_request_audit_option_pair_check', 'allow_once|allow_edits_session|allow_session|allow_folder|allow_always|switch_auto|deny|once|session|folder|persistent|mode|option_id IS NOT NULL|option_scope IS NOT NULL'),
      ('live_request_audit', 'live_request_audit_option_event_check', 'answered|option_id|option_scope'),
      ('live_request_audit', 'live_request_audit_auth_time_check', 'auth_time|> 0|answered')
    ) AS t(tbl, name, fragments)
  LOOP
    SELECT pg_get_constraintdef(oid), convalidated INTO def, validated
      FROM pg_constraint
     WHERE conname = expected.name AND conrelid = to_regclass('public.' || expected.tbl) AND contype = 'c';
    IF def IS NULL THEN
      RAISE EXCEPTION 'live_request_options verify: CHECK % is missing', expected.name;
    END IF;
    IF NOT validated THEN
      RAISE EXCEPTION 'live_request_options verify: CHECK % is not validated', expected.name;
    END IF;
    SELECT string_agg(f, ', ') INTO leftover FROM unnest(string_to_array(expected.fragments, '|')) AS f
     WHERE position(f IN def) = 0;
    IF leftover IS NOT NULL THEN
      RAISE EXCEPTION 'live_request_options verify: CHECK % lost fragments: %', expected.name, leftover;
    END IF;
  END LOOP;
END
$$;
