-- 202612291200_plans_and_usage_limits: runs after the folder's files of each phase, inside a rolled-back transaction.
-- Must RAISE on failure. After pre only the column, the index and the new limits of Free and Owner are checked. Those two
-- are checked only when they exist: Owner is created after pre on an empty database, and a bare schema has neither.
-- "The post file ran" = the backup table holds the record of the move.
DO $$
DECLARE
  post_ran boolean;
  wrong text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'bko_plan_features' AND column_name = 'is_per_member'
                    AND data_type = 'boolean' AND is_nullable = 'NO') THEN
    RAISE EXCEPTION 'plans_and_usage_limits verify: bko_plan_features.is_per_member is missing or has another shape';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_index i
                  WHERE i.indexrelid = to_regclass('public.memories_current_per_tenant_idx')
                    AND i.indrelid = 'public.memories'::regclass AND i.indisvalid
                    AND pg_get_indexdef(i.indexrelid) LIKE '%(tenant_id, archived_at, invalidated_at, scope, team_id, user_id)') THEN
    RAISE EXCEPTION 'plans_and_usage_limits verify: the index memories_current_per_tenant_idx is missing, invalid or on other columns';
  END IF;

  post_ran := EXISTS (SELECT 1 FROM allye_ops.plans_and_usage_limits_backup WHERE kind = 'move');

  -- expected values per plan, in the order of `names`; -1 = unlimited
  SELECT string_agg(format('%s %s', e.plan_name, f.feature_name), ', ' ORDER BY e.plan_name, f.feature_name) INTO wrong
    FROM (VALUES
      ('Free',         ARRAY[ 1,  1,  3,  5,   500,   500, 10, 50]),
      ('Free (alpha)', ARRAY[ 1,  1,  5,  5,   500,   500, 10, 50]),
      ('Self-hosted',  ARRAY[ 1,  1, -1, -1,    -1,    -1, -1, -1]),
      ('Paid',         ARRAY[-1, -1, -1, -1, 10240, 10000, -1, -1]),
      ('Owner',        ARRAY[-1, -1, -1, -1,    -1,    -1, -1, -1])
    ) AS e(plan_name, limits)
   CROSS JOIN LATERAL unnest(
     ARRAY['max_teams', 'max_members', 'max_projects', 'max_pats', 'storage_mb', 'max_memories', 'max_skills', 'max_kb_pages'],
     e.limits) AS f(feature_name, expected)
    LEFT JOIN public.bko_plans p ON p.name = e.plan_name
    LEFT JOIN public.bko_plan_features pf ON pf.plan_id = p.id AND pf.feature_name = f.feature_name
   WHERE CASE WHEN e.plan_name IN ('Free', 'Owner')
              THEN p.id IS NOT NULL AND (post_ran OR f.feature_name IN ('max_memories', 'max_skills', 'max_kb_pages'))
              ELSE post_ran END
     AND (pf.id IS NULL OR NOT pf.is_enabled OR coalesce(pf.limit_value, -1) <> f.expected
          OR pf.is_per_member <> (e.plan_name = 'Paid' AND f.expected > 0));
  IF wrong IS NOT NULL THEN
    RAISE EXCEPTION 'plans_and_usage_limits verify: missing or wrong limits: %', wrong;
  END IF;
END
$$;
