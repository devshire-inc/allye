-- 202610211210_drop_default_team_backfill_fn: manual rollback only, never run by CI (ALY-173 D-04, AC-07).
--
-- Recreates public.backfill_default_team_from_core_doc() exactly as
-- 202610041200_team_follows_project/10_default_team_backfill_fn.sql defines it (lines 39-120, with its
-- EXECUTE revokes). The function reads public.user_core_documents, but PL/pgSQL resolves tables only when it
-- runs, so creating it needs no table. Order: restore the tables first
-- (202610211200_archive_drop_core_documents/down.sql) and only then call the function. The runner rolls back
-- the newest folder first (this one), so this file must not refuse while the tables are missing: it prints a
-- NOTICE instead. Idempotent (CREATE OR REPLACE). It does not call the function and does not touch
-- user_tenant_settings.

DO $$
BEGIN
  IF to_regclass('public.user_core_documents') IS NULL THEN
    RAISE NOTICE 'drop_default_team_backfill_fn down: public.user_core_documents is missing; restore the tables with 202610211200_archive_drop_core_documents/down.sql before calling the function';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION public.backfill_default_team_from_core_doc()
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  doc record;
  meta jsonb;
  raw_team_id text;
  target_team_id text;
  target_tenant_id text;
  current_source text;
  written integer;
  processed integer := 0;
  updated integer := 0;
  skipped integer := 0;
BEGIN
  FOR doc IN
    SELECT d.id, d.user_id, d.metadata
      FROM public.user_core_documents d
     WHERE d.name = 'allye_mcp_active_team'
     ORDER BY d.id
  LOOP
    processed := processed + 1;

    meta := public.try_jsonb(doc.metadata);
    IF meta IS NULL OR jsonb_typeof(meta) <> 'object' OR jsonb_typeof(meta -> 'active_team_id') IS DISTINCT FROM 'string' THEN
      skipped := skipped + 1;
      CONTINUE;
    END IF;
    raw_team_id := meta ->> 'active_team_id';
    IF raw_team_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      skipped := skipped + 1;
      CONTINUE;
    END IF;

    SELECT t.id, t.tenant_id
      INTO target_team_id, target_tenant_id
      FROM public.teams t
     WHERE t.id IN (raw_team_id, lower(raw_team_id))
       AND t.deleted_at IS NULL
       AND EXISTS (SELECT 1 FROM public.team_members m
                    WHERE m.team_id = t.id AND m.user_id = doc.user_id)
       AND EXISTS (SELECT 1 FROM public.tenant_users tu
                    WHERE tu.tenant_id = t.tenant_id AND tu.user_id = doc.user_id
                      AND tu.status::text = 'active')
     LIMIT 1;
    IF NOT FOUND THEN
      skipped := skipped + 1;
      CONTINUE;
    END IF;

    INSERT INTO public.user_tenant_settings AS s
           (id, user_id, tenant_id, default_team_id, source, created_at, updated_at)
    VALUES (gen_random_uuid()::text, doc.user_id, target_tenant_id, target_team_id, 'core_doc',
            CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT (user_id, tenant_id) DO UPDATE
       SET default_team_id = EXCLUDED.default_team_id,
           updated_at = CURRENT_TIMESTAMP
     WHERE s.source = 'core_doc'
       AND s.default_team_id IS DISTINCT FROM EXCLUDED.default_team_id;
    GET DIAGNOSTICS written = ROW_COUNT;

    IF written > 0 THEN
      updated := updated + 1;
    ELSE
      SELECT s.source INTO current_source
        FROM public.user_tenant_settings s
       WHERE s.user_id = doc.user_id AND s.tenant_id = target_tenant_id;
      IF current_source IS DISTINCT FROM 'core_doc' THEN
        skipped := skipped + 1;
      END IF;
    END IF;
  END LOOP;

  RAISE NOTICE 'backfill_default_team_from_core_doc: processed=% updated=% skipped=%', processed, updated, skipped;
  RETURN jsonb_build_object('processed', processed, 'updated', updated, 'skipped', skipped);
END
$fn$;

REVOKE ALL ON FUNCTION public.try_jsonb(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.backfill_default_team_from_core_doc() FROM PUBLIC;
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.backfill_default_team_from_core_doc() FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
