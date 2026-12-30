-- 202612291800_hook_client_kinds / 00_schema.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-351 (D-01, D-10, NFR-01): a hook pairing and its credential may also name codex and opencode. The two rules only
-- get wider, so the build being replaced keeps working. No row is written. The locks are taken first, in the order of
-- the pairing exchange (pairings, then credentials), so the guard and the change see the same rules.
LOCK TABLE public."hook_pairings", public."hook_credentials" IN ACCESS EXCLUSIVE MODE;

-- Stops when a rule is not exactly the validated one of 202610222341_hook_credentials, also on a second run.
DO $$
DECLARE
  unexpected text;
BEGIN
  SELECT string_agg(format('%s (%s)', expected.name, coalesce(pg_get_constraintdef(c.oid), 'missing')), '; ' ORDER BY expected.name)
    INTO unexpected
    FROM (VALUES ('public.hook_pairings'::regclass, 'hook_pairings_client_kind_check'),
                 ('public.hook_credentials'::regclass, 'hook_credentials_client_kind_check')) AS expected(tbl, name)
    LEFT JOIN pg_constraint c ON c.conrelid = expected.tbl AND c.conname = expected.name
   WHERE c.oid IS NULL OR c.contype <> 'c' OR NOT c.convalidated
      OR pg_get_constraintdef(c.oid) <> 'CHECK (((client_kind)::text = ''claude-code''::text))';
  IF unexpected IS NOT NULL THEN
    RAISE EXCEPTION 'hook_client_kinds precondition failed: rules that are not the expected old ones: %', unexpected;
  END IF;
END
$$;

ALTER TABLE public."hook_pairings" DROP CONSTRAINT "hook_pairings_client_kind_check";
ALTER TABLE public."hook_pairings" ADD CONSTRAINT "hook_pairings_client_kind_check"
  CHECK ("client_kind" IN ('claude-code', 'codex', 'opencode')) NOT VALID;
ALTER TABLE public."hook_pairings" VALIDATE CONSTRAINT "hook_pairings_client_kind_check";

ALTER TABLE public."hook_credentials" DROP CONSTRAINT "hook_credentials_client_kind_check";
ALTER TABLE public."hook_credentials" ADD CONSTRAINT "hook_credentials_client_kind_check"
  CHECK ("client_kind" IN ('claude-code', 'codex', 'opencode')) NOT VALID;
ALTER TABLE public."hook_credentials" VALIDATE CONSTRAINT "hook_credentials_client_kind_check";
