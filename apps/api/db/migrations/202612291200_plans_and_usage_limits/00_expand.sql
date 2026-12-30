-- 202612291200_plans_and_usage_limits / 00_expand.sql: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-342 (BR-01, AC-23): the three new limits (memories, skills, pages) exist on Free and Owner before the new code
-- runs, because a missing row means the Free default. On an empty database Owner is created later (post phase of
-- 202610260350_alpha_plan_limits); the post file of this folder writes its rows again.

-- 1. Guards, before any write, the same as in the post file, so a problem stops the release before the new build is live:
--    an organization on another plan needs all its eight rows, and nobody may already have a plan with a new name.
DO $$
DECLARE
  gaps text;
  taken text;
BEGIN
  SELECT string_agg(format('%s: %s', g.name, g.missing), '; ' ORDER BY g.name)
    INTO gaps
    FROM (SELECT p.name, string_agg(f.name, ', ' ORDER BY f.name) AS missing
            FROM public.bko_plans p
           CROSS JOIN (VALUES ('max_teams'), ('max_members'), ('max_projects'), ('max_pats'), ('storage_mb'),
                              ('max_memories'), ('max_skills'), ('max_kb_pages')) AS f(name)
           WHERE p.name NOT IN ('Free', 'Owner')
             AND EXISTS (SELECT 1 FROM public.tenants t WHERE t.plan_id = p.id)
             AND NOT EXISTS (SELECT 1 FROM public.bko_plan_features pf WHERE pf.plan_id = p.id AND pf.feature_name = f.name)
           GROUP BY p.name) g;
  IF gaps IS NOT NULL THEN
    RAISE EXCEPTION 'plans_and_usage_limits: plans in use without a limit row (plan: missing limits): %', gaps;
  END IF;

  SELECT string_agg(p.name, ', ' ORDER BY p.name) INTO taken
    FROM public.bko_plans p WHERE p.name IN ('Self-hosted', 'Paid', 'Free (alpha)');
  IF taken IS NOT NULL THEN
    RAISE EXCEPTION 'plans_and_usage_limits: these plans already exist and were not made by this migration; rename them first: %', taken;
  END IF;
END
$$;

-- 2. limit_value counts per active or invited person when true (BR-09).
ALTER TABLE public."bko_plan_features" ADD COLUMN "is_per_member" BOOLEAN NOT NULL DEFAULT false;

-- 3. What down.sql needs; it also makes the move of the post file run once.
CREATE SCHEMA IF NOT EXISTS allye_ops;
CREATE TABLE IF NOT EXISTS allye_ops.plans_and_usage_limits_backup (
  kind       text        NOT NULL,
  ref        text        NOT NULL,
  data       jsonb       NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, ref)
);
ALTER TABLE allye_ops.plans_and_usage_limits_backup ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON allye_ops.plans_and_usage_limits_backup FROM PUBLIC;

INSERT INTO allye_ops.plans_and_usage_limits_backup (kind, ref, data)
SELECT 'feature', p.name || ':' || f.name,
       coalesce((SELECT jsonb_build_object('existed', true, 'limit_value', pf.limit_value, 'is_enabled', pf.is_enabled)
                   FROM public.bko_plan_features pf WHERE pf.plan_id = p.id AND pf.feature_name = f.name),
                jsonb_build_object('existed', false))
  FROM public.bko_plans p
 CROSS JOIN (VALUES ('max_memories'), ('max_skills'), ('max_kb_pages')) AS f(name)
 WHERE p.name IN ('Free', 'Owner')
ON CONFLICT (kind, ref) DO NOTHING;

-- 4. The new limits of Free and Owner.
INSERT INTO public.bko_plan_features (id, plan_id, feature_name, limit_value, is_enabled)
SELECT gen_random_uuid()::text, p.id, v.feature_name, CASE WHEN p.name = 'Free' THEN v.free_limit END, true
  FROM public.bko_plans p
 CROSS JOIN (VALUES ('max_memories', 500), ('max_skills', 10), ('max_kb_pages', 50)) AS v(feature_name, free_limit)
 WHERE p.name IN ('Free', 'Owner')
ON CONFLICT (plan_id, feature_name) DO UPDATE
  SET limit_value = EXCLUDED.limit_value, is_per_member = false, is_enabled = true;
