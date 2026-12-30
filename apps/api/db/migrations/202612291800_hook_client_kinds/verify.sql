-- 202612291800_hook_client_kinds: runs after the folder's pre file, inside a rolled-back transaction.
-- Must RAISE on failure. Catalog reads only: each rule is on its own table, validated, and names exactly the three kinds.
DO $$
DECLARE
  wrong text;
BEGIN
  SELECT string_agg(format('%s (%s)', expected.name, coalesce(pg_get_constraintdef(c.oid), 'missing')), '; ' ORDER BY expected.name)
    INTO wrong
    FROM (VALUES ('hook_pairings', 'hook_pairings_client_kind_check'),
                 ('hook_credentials', 'hook_credentials_client_kind_check')) AS expected(tbl, name)
    LEFT JOIN pg_constraint c ON c.conrelid = to_regclass('public.' || expected.tbl) AND c.conname = expected.name
   WHERE c.oid IS NULL OR c.contype <> 'c' OR NOT c.convalidated
      OR pg_get_constraintdef(c.oid) <> 'CHECK (((client_kind)::text = ANY ((ARRAY[''claude-code''::character varying, ''codex''::character varying, ''opencode''::character varying])::text[])))';
  IF wrong IS NOT NULL THEN
    RAISE EXCEPTION 'hook_client_kinds verify: rules that do not name exactly claude-code, codex and opencode, or are not validated: %', wrong;
  END IF;
END
$$;
