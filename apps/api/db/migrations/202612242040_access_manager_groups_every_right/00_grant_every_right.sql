-- 202612242040_access_manager_groups_every_right: phase pre (own transaction, before the deploy).
-- allye:lock-timeout=5s
-- ALY-304: the Admin group of a new organization gets every action of every module, but groups of older organizations
-- never got the rights that were added later (memories manage/export/import, audit, analytics, ...). Since ALY-300 nobody
-- can give a right they do not hold, so they cannot repair it in the app. This completes every organization group that
-- manages access.
-- Only adds rows: ON CONFLICT DO NOTHING keeps an existing row, also one that was turned off (is_granted = false).

INSERT INTO public.access_group_permissions (id, group_id, module, action, is_granted, created_at)
SELECT gen_random_uuid()::text, g.id, m.module, a.action, true, CURRENT_TIMESTAMP
  FROM public.access_groups g
  JOIN public.access_group_permissions manages
    ON manages.group_id = g.id
   AND manages.module = 'access_management'::public."ClientModule"
   AND manages.action = 'manage'::public."ModuleAction"
   AND manages.is_granted
 CROSS JOIN unnest(enum_range(NULL::public."ClientModule")) AS m(module)
 CROSS JOIN unnest(enum_range(NULL::public."ModuleAction")) AS a(action)
 WHERE g.tenant_id IS NOT NULL
ON CONFLICT (group_id, module, action) DO NOTHING;

-- In this transaction, not only in verify.sql: the runner calls verify.sql after this file is saved, so a failure there
-- would undo nothing. The message holds a count only (AC-05).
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
