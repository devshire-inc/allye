-- 202610260350_alpha_plan_limits: manual rollback only, never run by CI. Dry run on HML first. Limits stop
-- applying simply by rolling the API back; use this only to undo the data itself (ALY-238.1).
-- Restores from allye_ops.alpha_plan_limits_backup (written by 00_alpha_plan_limits.post.sql on its first run):
--   * the Owner tenant goes back to its previous plan (when that plan still exists; otherwise NOTICE, move it by hand);
--   * Free feature rows created by the migration are deleted, pre-existing ones get their old values back;
--   * Owner feature rows and the Owner plan are removed only when the migration created them and no tenant or
--     subscription still references the plan.
-- The 'Free' plan row is touched only when the pre file created it on a database that had none (then it is deleted
-- if nothing references it). Without the backup table nothing is changed.
DO $$
DECLARE
  rec record;
  owner_id text;
  owner_created boolean;
BEGIN
  IF to_regclass('allye_ops.alpha_plan_limits_backup') IS NULL THEN
    RAISE NOTICE 'alpha_plan_limits down: allye_ops.alpha_plan_limits_backup is missing, nothing to restore';
    RETURN;
  END IF;
  SELECT id INTO owner_id FROM public.bko_plans WHERE name = 'Owner';

  FOR rec IN SELECT ref, data FROM allye_ops.alpha_plan_limits_backup WHERE kind = 'tenant_plan' LOOP
    IF EXISTS (SELECT 1 FROM public.bko_plans WHERE id = rec.data ->> 'previous_plan_id') THEN
      UPDATE public.tenants SET plan_id = rec.data ->> 'previous_plan_id' WHERE id = rec.ref;
    ELSE
      RAISE NOTICE 'alpha_plan_limits down: previous plan % of tenant % no longer exists; set tenants.plan_id by hand', rec.data ->> 'previous_plan_id', rec.ref;
    END IF;
  END LOOP;

  FOR rec IN SELECT ref, data FROM allye_ops.alpha_plan_limits_backup WHERE kind = 'free_feature' LOOP
    IF (rec.data ->> 'existed')::boolean THEN
      UPDATE public.bko_plan_features
         SET limit_value = (rec.data ->> 'limit_value')::integer, is_enabled = (rec.data ->> 'is_enabled')::boolean
       WHERE feature_name = rec.ref
         AND plan_id = (SELECT id FROM public.bko_plans WHERE name = 'Free' AND type = 'free');
    ELSE
      DELETE FROM public.bko_plan_features
       WHERE feature_name = rec.ref
         AND plan_id = (SELECT id FROM public.bko_plans WHERE name = 'Free' AND type = 'free');
    END IF;
  END LOOP;

  IF owner_id IS NOT NULL THEN
    FOR rec IN SELECT ref, data FROM allye_ops.alpha_plan_limits_backup WHERE kind = 'owner_feature' AND ref LIKE owner_id || ':%' LOOP
      IF (rec.data ->> 'existed')::boolean THEN
        UPDATE public.bko_plan_features
           SET limit_value = (rec.data ->> 'limit_value')::integer, is_enabled = (rec.data ->> 'is_enabled')::boolean
         WHERE plan_id = owner_id AND feature_name = substring(rec.ref from length(owner_id) + 2);
      ELSE
        DELETE FROM public.bko_plan_features
         WHERE plan_id = owner_id AND feature_name = substring(rec.ref from length(owner_id) + 2);
      END IF;
    END LOOP;
    SELECT true INTO owner_created FROM allye_ops.alpha_plan_limits_backup WHERE kind = 'owner_plan_created' AND ref = 'Owner';
    IF coalesce(owner_created, false) THEN
      IF EXISTS (SELECT 1 FROM public.tenants WHERE plan_id = owner_id)
         OR EXISTS (SELECT 1 FROM public.bko_subscriptions WHERE plan_id = owner_id)
         OR EXISTS (SELECT 1 FROM public.bko_plan_features WHERE plan_id = owner_id) THEN
        RAISE NOTICE 'alpha_plan_limits down: Owner plan is still referenced, left in place';
      ELSE
        DELETE FROM public.bko_plans WHERE id = owner_id;
      END IF;
    END IF;
  END IF;

  FOR rec IN SELECT data FROM allye_ops.alpha_plan_limits_backup WHERE kind = 'free_plan_created' LOOP
    IF EXISTS (SELECT 1 FROM public.tenants WHERE plan_id = rec.data ->> 'plan_id')
       OR EXISTS (SELECT 1 FROM public.bko_subscriptions WHERE plan_id = rec.data ->> 'plan_id') THEN
      RAISE NOTICE 'alpha_plan_limits down: Free plan % created by the migration is still referenced, left in place', rec.data ->> 'plan_id';
    ELSE
      DELETE FROM public.bko_plan_features WHERE plan_id = rec.data ->> 'plan_id';
      DELETE FROM public.bko_plans WHERE id = rec.data ->> 'plan_id';
    END IF;
  END LOOP;
END
$$;
DROP TABLE IF EXISTS allye_ops.alpha_plan_limits_backup;
