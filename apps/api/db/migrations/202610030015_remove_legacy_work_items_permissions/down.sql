-- 202610030015_remove_legacy_work_items_permissions: manual rollback only, never run by CI.
-- Restores the work_items/boards grants deleted by 00_delete_permissions.post.sql from the copy in
-- allye_ops.removed_access_group_permissions. Only useful together with an app rollback to a build
-- that still has the Work Items backend. Grants re-created since then are kept (ON CONFLICT).

INSERT INTO public.access_group_permissions (id, group_id, module, action, is_granted, created_at)
SELECT r.id, r.group_id, r.module::public."ClientModule", r.action::public."ModuleAction",
       r.is_granted, r.created_at
  FROM allye_ops.removed_access_group_permissions r
  JOIN public.access_groups g ON g.id = r.group_id
 WHERE r.migration = '202610030015_remove_legacy_work_items_permissions'
ON CONFLICT DO NOTHING;

DELETE FROM allye_ops.removed_access_group_permissions
 WHERE migration = '202610030015_remove_legacy_work_items_permissions';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM allye_ops.removed_access_group_permissions) THEN
    DROP TABLE allye_ops.removed_access_group_permissions;
  END IF;
END
$$;
