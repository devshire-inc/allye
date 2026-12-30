-- 202610260350_alpha_plan_limits: verify, runs after the folder's files of the post phase (ALY-238.1; AC-02, AC-19).
-- RAISEs EXCEPTION naming the first missing/wrong item. The runner also runs verify.sql after the PRE phase, when the
-- post file has not run yet: (a) is then skipped with a NOTICE. "The post file ran" = allye_ops.alpha_plan_limits_backup
-- holds the free_feature records the post file writes first (the table itself is created by the pre file).
--   (a) AC-02: the Free plan (by name) has the five feature rows at the BR-01 values, enabled; the Owner plan
--       (enterprise, active) exists with the five rows at NULL limit, enabled.
--   (b) AC-19, only when the storage schema exists (to_regclass('storage.buckets')): the `uploads` bucket is private
--       and storage.objects has no INSERT/UPDATE/DELETE (or ALL) policy for anon, authenticated or PUBLIC that can
--       touch `uploads` (an expression naming 'uploads', or one that does not restrict bucket_id at all).
--       A missing `uploads` bucket row passes with a NOTICE (HML has none): nothing is public.

DO $$
DECLARE
  free_id text;
  owner_id text;
  feat record;
  pf record;
  post_ran boolean := true;
BEGIN
  IF to_regclass('allye_ops.alpha_plan_limits_backup') IS NULL
     OR NOT EXISTS (SELECT 1 FROM allye_ops.alpha_plan_limits_backup WHERE kind = 'free_feature') THEN
    RAISE NOTICE 'alpha_plan_limits verify: post file not applied yet, plan rows not checked';
    post_ran := false;
  END IF;
  IF post_ran THEN
  SELECT id INTO free_id FROM public.bko_plans WHERE name = 'Free' AND type = 'free' AND is_active;
  IF free_id IS NULL THEN
    RAISE EXCEPTION 'alpha_plan_limits verify: missing active plan of type free named ''Free''';
  END IF;
  FOR feat IN
    SELECT * FROM (VALUES ('max_teams', 1), ('max_members', 1), ('max_projects', 5), ('max_pats', 5), ('storage_mb', 500)) AS v(name, lim)
  LOOP
    SELECT limit_value, is_enabled INTO pf FROM public.bko_plan_features WHERE plan_id = free_id AND feature_name = feat.name;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'alpha_plan_limits verify: missing Free plan feature row %', feat.name;
    END IF;
    IF pf.limit_value IS DISTINCT FROM feat.lim OR NOT pf.is_enabled THEN
      RAISE EXCEPTION 'alpha_plan_limits verify: Free plan feature % is limit_value % / is_enabled %, expected % / true',
        feat.name, coalesce(pf.limit_value::text, 'NULL'), pf.is_enabled, feat.lim;
    END IF;
  END LOOP;

  SELECT id INTO owner_id FROM public.bko_plans WHERE name = 'Owner' AND type = 'enterprise' AND is_active;
  IF owner_id IS NULL THEN
    RAISE EXCEPTION 'alpha_plan_limits verify: missing active enterprise plan ''Owner''';
  END IF;
  FOR feat IN
    SELECT * FROM (VALUES ('max_teams'), ('max_members'), ('max_projects'), ('max_pats'), ('storage_mb')) AS v(name)
  LOOP
    SELECT limit_value, is_enabled INTO pf FROM public.bko_plan_features WHERE plan_id = owner_id AND feature_name = feat.name;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'alpha_plan_limits verify: missing Owner plan feature row %', feat.name;
    END IF;
    IF pf.limit_value IS NOT NULL OR NOT pf.is_enabled THEN
      RAISE EXCEPTION 'alpha_plan_limits verify: Owner plan feature % is limit_value % / is_enabled %, expected NULL / true',
        feat.name, coalesce(pf.limit_value::text, 'NULL'), pf.is_enabled;
    END IF;
  END LOOP;

  END IF;

  -- (b) AC-19
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    DECLARE
      is_public boolean;
      bad text;
    BEGIN
      SELECT b.public INTO is_public FROM storage.buckets b WHERE b.id = 'uploads';
      IF NOT FOUND THEN
        RAISE NOTICE 'alpha_plan_limits verify: storage bucket uploads does not exist, bucket checks skipped';
      ELSIF coalesce(is_public, true) THEN
        RAISE EXCEPTION 'alpha_plan_limits verify: storage bucket uploads is public, it must be private';
      END IF;
      IF to_regclass('storage.objects') IS NOT NULL THEN
        SELECT string_agg(format('%I (%s for %s)', p.policyname, p.cmd, p.roles::text), ', ')
          INTO bad
          FROM pg_policies p
         WHERE p.schemaname = 'storage' AND p.tablename = 'objects'
           AND p.cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
           AND (p.roles && ARRAY['anon', 'authenticated', 'public']::name[])
           AND (coalesce(p.qual, '') || ' ' || coalesce(p.with_check, '') LIKE '%uploads%'
                OR coalesce(p.qual, '') || ' ' || coalesce(p.with_check, '') NOT LIKE '%bucket_id%');
        IF bad IS NOT NULL THEN
          RAISE EXCEPTION 'alpha_plan_limits verify: storage.objects has a write policy reachable by anon/authenticated on uploads: %', bad;
        END IF;
      END IF;
    END;
  END IF;
END
$$;
