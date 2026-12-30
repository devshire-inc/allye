-- 202612242040_access_manager_groups_every_right: runs after the phase of this folder, inside a rolled-back
-- transaction. Must RAISE on failure. The same check as in the migration, for a run by hand.
-- A row with is_granted = false counts as present: somebody turned that right off on purpose.
DO $$
DECLARE
  missing integer;
BEGIN
  SELECT count(*) INTO missing
    FROM public.access_groups g
    JOIN public.access_group_permissions manages
      ON manages.group_id = g.id AND manages.module::text = 'access_management' AND manages.action::text = 'manage' AND manages.is_granted
   CROSS JOIN unnest(enum_range(NULL::public."ClientModule")) AS m(module)
   CROSS JOIN unnest(enum_range(NULL::public."ModuleAction")) AS a(action)
   WHERE g.tenant_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM public.access_group_permissions p
        WHERE p.group_id = g.id AND p.module = m.module AND p.action = a.action);
  IF missing > 0 THEN
    RAISE EXCEPTION 'access_manager_groups: % rights still missing in groups that manage access', missing;
  END IF;
END
$$;
