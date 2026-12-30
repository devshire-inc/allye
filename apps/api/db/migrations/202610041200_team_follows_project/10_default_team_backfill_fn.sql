-- 202610041200_team_follows_project / 10_default_team_backfill_fn.sql: phase pre (own transaction).
-- ALY-15 BR-08 / D-19 / D-25: the core doc -> default team backfill, as a re-runnable function.
-- The post file 60_default_team_backfill.post.sql calls it once the new build is live, and it is
-- called again by hand immediately before the spec-3 (MCP) deploy:
--   SELECT public.backfill_default_team_from_core_doc();
-- CREATE OR REPLACE only; no table is touched here. EXECUTE is revoked from PUBLIC/anon/authenticated
-- so PostgREST cannot call either function over RPC.
--
-- Source: user_core_documents named 'allye_mcp_active_team' (one per user, no tenant). Its metadata
-- is a JSON string like {"active_team_id": "<uuid>", "active_team_name": "<name>"}; only
-- active_team_id is read. The tenant is the team's tenant.

-- Returns the text parsed as jsonb, or NULL when it is NULL, blank or not valid JSON. Never raises.
CREATE OR REPLACE FUNCTION public.try_jsonb(input text)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF input IS NULL OR btrim(input) = '' THEN
    RETURN NULL;
  END IF;
  RETURN input::jsonb;
EXCEPTION
  WHEN data_exception THEN
    RETURN NULL;
END
$fn$;

-- Copies each core doc's active team into user_tenant_settings (source 'core_doc') when:
--   * metadata parses to a JSON object whose active_team_id is a UUID string;
--   * that team exists and is not deleted;
--   * the user is a member of the team and an active TenantUser of the team's tenant;
--   * the (user, tenant) row is absent or has source 'core_doc' (a 'user' row is never overwritten).
-- Anything else is counted as skipped; the function never raises for a bad doc and never touches
-- the doc. Returns {"processed": n, "updated": n, "skipped": n}; processed - updated - skipped is the
-- number of core_doc rows that already held the doc's team (left as they were).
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
      EXECUTE format('REVOKE ALL ON FUNCTION public.try_jsonb(text) FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON FUNCTION public.backfill_default_team_from_core_doc() FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
