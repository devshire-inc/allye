-- 202612291200_plans_and_usage_limits: manual rollback only, never run by CI (ALY-342 AC-20). Roll the API back first:
-- that alone stops the new limits. Run this only if the plans must go back too.
-- Stops, and changes nothing, when an organization is on Self-hosted or Paid: the operator moves those first.
-- Organizations on "Free (alpha)" go back to Free, Free and Owner get their earlier limits, organizations that moved to
-- another plan since keep it, and a new plan is deleted only when nothing uses it. No item of any user changes.
DO $$
DECLARE
  blocked text;
  free_id  text := (SELECT id FROM public.bko_plans WHERE name = 'Free');
  alpha_id text := (SELECT b.data ->> 'plan_id' FROM allye_ops.plans_and_usage_limits_backup b WHERE b.kind = 'plan_created' AND b.ref = 'Free (alpha)');
  rec record;
BEGIN
  SELECT string_agg(format('%s (%s)', t.id, p.name), ', ' ORDER BY p.name, t.id) INTO blocked
    FROM public.tenants t JOIN public.bko_plans p ON p.id = t.plan_id
   WHERE p.name IN ('Self-hosted', 'Paid');
  IF blocked IS NOT NULL THEN
    RAISE EXCEPTION 'plans_and_usage_limits down: organizations on Self-hosted or Paid, move them to another plan first: %', blocked;
  END IF;

  UPDATE public.tenants SET plan_id = free_id WHERE plan_id = alpha_id;
  UPDATE public.bko_subscriptions SET plan_id = free_id WHERE plan_id = alpha_id;

  FOR rec IN
    SELECT p.id AS plan_id, split_part(b.ref, ':', 2) AS feature_name, b.data
      FROM allye_ops.plans_and_usage_limits_backup b JOIN public.bko_plans p ON p.name = split_part(b.ref, ':', 1)
     WHERE b.kind = 'feature'
  LOOP
    IF (rec.data ->> 'existed')::boolean THEN
      UPDATE public.bko_plan_features
         SET limit_value = (rec.data ->> 'limit_value')::integer, is_enabled = (rec.data ->> 'is_enabled')::boolean
       WHERE plan_id = rec.plan_id AND feature_name = rec.feature_name;
    ELSE
      DELETE FROM public.bko_plan_features WHERE plan_id = rec.plan_id AND feature_name = rec.feature_name;
    END IF;
  END LOOP;

  FOR rec IN SELECT ref AS name, data ->> 'plan_id' AS plan_id FROM allye_ops.plans_and_usage_limits_backup WHERE kind = 'plan_created' LOOP
    IF EXISTS (SELECT 1 FROM public.tenants WHERE plan_id = rec.plan_id)
       OR EXISTS (SELECT 1 FROM public.bko_subscriptions WHERE plan_id = rec.plan_id)
       OR EXISTS (SELECT 1 FROM public.bko_price_history WHERE plan_id = rec.plan_id) THEN
      RAISE NOTICE 'plans_and_usage_limits down: the plan % is still in use and stays; rename it before this folder runs again', rec.name;
    ELSE
      DELETE FROM public.bko_plan_features WHERE plan_id = rec.plan_id;
      DELETE FROM public.bko_plans WHERE id = rec.plan_id;
    END IF;
  END LOOP;
END
$$;

DROP INDEX IF EXISTS public."memories_current_per_tenant_idx";
ALTER TABLE public."bko_plan_features" DROP COLUMN "is_per_member";
DROP TABLE allye_ops.plans_and_usage_limits_backup;
