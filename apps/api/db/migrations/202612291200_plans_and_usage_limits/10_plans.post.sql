-- 202612291200_plans_and_usage_limits / 10_plans.post.sql: phase post (own transaction, after the new build is healthy).
-- ALY-342 (BR-01, BR-10, D-03 to D-05, D-07, AC-23): the plans Self-hosted, Paid and "Free (alpha)", the eight limits of
-- every plan, and the one move of the existing accounts from Free to "Free (alpha)". Safe to run again: the move runs
-- once (kind 'move' of the backup table). A database without Free or Owner (a bare schema, as in db:migrate:check) only gets
-- the new plans.

-- 1. Guards, before any write.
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

  -- A plan somebody made by hand under one of the new names is never taken over.
  SELECT string_agg(p.name, ', ' ORDER BY p.name) INTO taken
    FROM public.bko_plans p
   WHERE p.name IN ('Self-hosted', 'Paid', 'Free (alpha)')
     AND NOT EXISTS (SELECT 1 FROM allye_ops.plans_and_usage_limits_backup b WHERE b.kind = 'plan_created' AND b.ref = p.name);
  IF taken IS NOT NULL THEN
    RAISE EXCEPTION 'plans_and_usage_limits: these plans already exist and were not made by this migration; rename them first: %', taken;
  END IF;
END
$$;

-- 2. The earlier limits of Free and Owner, for down.sql (the first run wins).
INSERT INTO allye_ops.plans_and_usage_limits_backup (kind, ref, data)
SELECT 'feature', p.name || ':' || f.name,
       coalesce((SELECT jsonb_build_object('existed', true, 'limit_value', pf.limit_value, 'is_enabled', pf.is_enabled)
                   FROM public.bko_plan_features pf WHERE pf.plan_id = p.id AND pf.feature_name = f.name),
                jsonb_build_object('existed', false))
  FROM public.bko_plans p
 CROSS JOIN (VALUES ('max_teams'), ('max_members'), ('max_projects'), ('max_pats'), ('storage_mb'),
                    ('max_memories'), ('max_skills'), ('max_kb_pages')) AS f(name)
 WHERE p.name IN ('Free', 'Owner')
ON CONFLICT (kind, ref) DO NOTHING;

-- 3. The new plans. `type` stays free or paid: the app hides team features by type. Prices are per person: 10 a month,
--    or 96 a year (8 a month).
WITH created AS (
  INSERT INTO public.bko_plans (id, name, type, price_monthly, price_yearly, is_active)
  VALUES (gen_random_uuid()::text, 'Self-hosted', 'free', NULL, NULL, true),
         (gen_random_uuid()::text, 'Paid', 'paid', 10, 96, true),
         (gen_random_uuid()::text, 'Free (alpha)', 'free', NULL, NULL, true)
  ON CONFLICT (name) DO NOTHING
  RETURNING id, name
)
INSERT INTO allye_ops.plans_and_usage_limits_backup (kind, ref, data)
SELECT 'plan_created', name, jsonb_build_object('plan_id', id) FROM created
ON CONFLICT (kind, ref) DO NOTHING;

-- 4. The eight limits of every plan (NULL = unlimited; storage in MB).
INSERT INTO public.bko_plan_features (id, plan_id, feature_name, limit_value, is_per_member, is_enabled)
SELECT gen_random_uuid()::text, p.id, v.feature_name, v.limit_value, v.is_per_member, true
  FROM (VALUES
    ('Free',         'max_teams',        1, false),
    ('Free',         'max_members',      1, false),
    ('Free',         'max_projects',     3, false),
    ('Free',         'max_pats',         5, false),
    ('Free',         'storage_mb',     500, false),
    ('Free',         'max_memories',   500, false),
    ('Free',         'max_skills',      10, false),
    ('Free',         'max_kb_pages',    50, false),
    ('Free (alpha)', 'max_teams',        1, false),
    ('Free (alpha)', 'max_members',      1, false),
    ('Free (alpha)', 'max_projects',     5, false),
    ('Free (alpha)', 'max_pats',         5, false),
    ('Free (alpha)', 'storage_mb',     500, false),
    ('Free (alpha)', 'max_memories',   500, false),
    ('Free (alpha)', 'max_skills',      10, false),
    ('Free (alpha)', 'max_kb_pages',    50, false),
    ('Self-hosted',  'max_teams',        1, false),
    ('Self-hosted',  'max_members',      1, false),
    ('Self-hosted',  'max_projects',  NULL, false),
    ('Self-hosted',  'max_pats',      NULL, false),
    ('Self-hosted',  'storage_mb',    NULL, false),
    ('Self-hosted',  'max_memories',  NULL, false),
    ('Self-hosted',  'max_skills',    NULL, false),
    ('Self-hosted',  'max_kb_pages',  NULL, false),
    ('Paid',         'max_teams',     NULL, false),
    ('Paid',         'max_members',   NULL, false),
    ('Paid',         'max_projects',  NULL, false),
    ('Paid',         'max_pats',      NULL, false),
    ('Paid',         'storage_mb',   10240, true),
    ('Paid',         'max_memories', 10000, true),
    ('Paid',         'max_skills',    NULL, false),
    ('Paid',         'max_kb_pages',  NULL, false),
    ('Owner',        'max_teams',     NULL, false),
    ('Owner',        'max_members',   NULL, false),
    ('Owner',        'max_projects',  NULL, false),
    ('Owner',        'max_pats',      NULL, false),
    ('Owner',        'storage_mb',    NULL, false),
    ('Owner',        'max_memories',  NULL, false),
    ('Owner',        'max_skills',    NULL, false),
    ('Owner',        'max_kb_pages',  NULL, false)
  ) AS v(plan_name, feature_name, limit_value, is_per_member)
  JOIN public.bko_plans p ON p.name = v.plan_name
ON CONFLICT (plan_id, feature_name) DO UPDATE
  SET limit_value = EXCLUDED.limit_value, is_per_member = EXCLUDED.is_per_member, is_enabled = true;

-- 5. The accounts that exist now keep 5 projects (BR-10). Once: later sign-ups stay on Free.
DO $$
DECLARE
  free_id  text := (SELECT id FROM public.bko_plans WHERE name = 'Free');
  alpha_id text := (SELECT id FROM public.bko_plans WHERE name = 'Free (alpha)');
  moved    text[];
BEGIN
  IF EXISTS (SELECT 1 FROM allye_ops.plans_and_usage_limits_backup WHERE kind = 'move') THEN
    RETURN;
  END IF;
  WITH m AS (UPDATE public.tenants SET plan_id = alpha_id WHERE plan_id = free_id RETURNING id)
  SELECT coalesce(array_agg(id), '{}') INTO moved FROM m;
  UPDATE public.bko_subscriptions SET plan_id = alpha_id WHERE plan_id = free_id AND tenant_id = ANY (moved);
  INSERT INTO allye_ops.plans_and_usage_limits_backup (kind, ref, data)
  VALUES ('move', 'Free (alpha)', jsonb_build_object('tenants', to_jsonb(moved)));
END
$$;
