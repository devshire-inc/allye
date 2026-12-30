-- 202610260350_alpha_plan_limits: phase post (ALY-238.1; BR-01, BR-03, BR-04, D-05, D-71). Idempotent, rerun-safe.
--   1. Guard (AC-20): exactly one active plan of type free named exactly 'Free', else RAISE listing the plan names
--      found; nothing is written before it. The PROD Free plan is a manual row: it is matched BY NAME, never by id.
--   2. The five Free feature rows are upserted to the BR-01 values (ON CONFLICT (plan_id, feature_name) DO UPDATE).
--   3. The 'Owner' plan (enterprise, active) is created when missing, with the five feature rows at NULL limit
--      (unlimited) and enabled.
--   4. Tenant f830801e-ccec-4a8c-951d-d4bae52f6dce moves to the Owner plan (no-op without that tenant, AC-03).
-- What the file overwrites or creates is recorded once in allye_ops.alpha_plan_limits_backup (ON CONFLICT DO NOTHING
-- keeps the first, pre-migration state on reruns) so down.sql can restore it.

DO $$
DECLARE
  found_names text;
  n_free integer;
BEGIN
  SELECT count(*), coalesce(string_agg(format('%L', p.name), ', ' ORDER BY p.name), '(none)')
    INTO n_free, found_names
    FROM public.bko_plans p
   WHERE p.type = 'free' AND p.is_active AND p.name = 'Free';
  IF n_free <> 1 THEN
    RAISE EXCEPTION 'alpha_plan_limits: expected exactly one active plan of type free named exactly ''Free'', found % (matching: %; all free-type or Free-like plans: %)',
      n_free,
      found_names,
      coalesce((SELECT string_agg(format('%L (type %s, active %s)', p.name, p.type, CASE WHEN p.is_active THEN 'true' ELSE 'false' END), ', ' ORDER BY p.name)
                  FROM public.bko_plans p
                 WHERE p.type = 'free' OR lower(p.name) = 'free'), '(none)');
  END IF;
END
$$;

CREATE SCHEMA IF NOT EXISTS allye_ops;
CREATE TABLE IF NOT EXISTS allye_ops.alpha_plan_limits_backup (
  kind       text        NOT NULL,
  ref        text        NOT NULL,
  data       jsonb       NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, ref)
);
ALTER TABLE allye_ops.alpha_plan_limits_backup ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON allye_ops.alpha_plan_limits_backup FROM PUBLIC;

-- Pre-migration state of the Free feature rows (existed = false: the row is created here).
INSERT INTO allye_ops.alpha_plan_limits_backup (kind, ref, data)
SELECT 'free_feature', f.name,
       coalesce((SELECT jsonb_build_object('existed', true, 'limit_value', pf.limit_value, 'is_enabled', pf.is_enabled)
                   FROM public.bko_plan_features pf
                  WHERE pf.plan_id = (SELECT id FROM public.bko_plans WHERE name = 'Free' AND type = 'free' AND is_active)
                    AND pf.feature_name = f.name),
                jsonb_build_object('existed', false))
  FROM (VALUES ('max_teams'), ('max_members'), ('max_projects'), ('max_pats'), ('storage_mb')) AS f(name)
ON CONFLICT (kind, ref) DO NOTHING;

INSERT INTO public.bko_plan_features (id, plan_id, feature_name, limit_value, is_enabled)
SELECT gen_random_uuid()::text, (SELECT id FROM public.bko_plans WHERE name = 'Free' AND type = 'free' AND is_active),
       v.feature_name, v.limit_value, true
  FROM (VALUES ('max_teams', 1), ('max_members', 1), ('max_projects', 5), ('max_pats', 5), ('storage_mb', 500)) AS v(feature_name, limit_value)
ON CONFLICT (plan_id, feature_name) DO UPDATE
  SET limit_value = EXCLUDED.limit_value, is_enabled = true;

-- Owner plan: record that this migration created it (only when it did not exist), then upsert.
INSERT INTO allye_ops.alpha_plan_limits_backup (kind, ref, data)
SELECT 'owner_plan_created', 'Owner', '{"created": true}'::jsonb
 WHERE NOT EXISTS (SELECT 1 FROM public.bko_plans WHERE name = 'Owner')
ON CONFLICT (kind, ref) DO NOTHING;

INSERT INTO public.bko_plans (id, name, type, is_active)
VALUES (gen_random_uuid()::text, 'Owner', 'enterprise', true)
ON CONFLICT (name) DO UPDATE SET type = 'enterprise', is_active = true;

INSERT INTO allye_ops.alpha_plan_limits_backup (kind, ref, data)
SELECT 'owner_feature', o.id || ':' || f.name,
       coalesce((SELECT jsonb_build_object('existed', true, 'limit_value', pf.limit_value, 'is_enabled', pf.is_enabled)
                   FROM public.bko_plan_features pf WHERE pf.plan_id = o.id AND pf.feature_name = f.name),
                jsonb_build_object('existed', false))
  FROM public.bko_plans o
  CROSS JOIN (VALUES ('max_teams'), ('max_members'), ('max_projects'), ('max_pats'), ('storage_mb')) AS f(name)
 WHERE o.name = 'Owner'
ON CONFLICT (kind, ref) DO NOTHING;

INSERT INTO public.bko_plan_features (id, plan_id, feature_name, limit_value, is_enabled)
SELECT gen_random_uuid()::text, o.id, f.name, NULL, true
  FROM public.bko_plans o
  CROSS JOIN (VALUES ('max_teams'), ('max_members'), ('max_projects'), ('max_pats'), ('storage_mb')) AS f(name)
 WHERE o.name = 'Owner'
ON CONFLICT (plan_id, feature_name) DO UPDATE
  SET limit_value = NULL, is_enabled = true;

-- Owner tenant: remember its previous plan (first run only), then move it to Owner. No tenant, nothing happens.
INSERT INTO allye_ops.alpha_plan_limits_backup (kind, ref, data)
SELECT 'tenant_plan', t.id, jsonb_build_object('previous_plan_id', t.plan_id)
  FROM public.tenants t
 WHERE t.id = 'f830801e-ccec-4a8c-951d-d4bae52f6dce'
   AND t.plan_id <> (SELECT id FROM public.bko_plans WHERE name = 'Owner')
ON CONFLICT (kind, ref) DO NOTHING;

UPDATE public.tenants
   SET plan_id = (SELECT id FROM public.bko_plans WHERE name = 'Owner')
 WHERE id = 'f830801e-ccec-4a8c-951d-d4bae52f6dce'
   AND plan_id IS DISTINCT FROM (SELECT id FROM public.bko_plans WHERE name = 'Owner');
