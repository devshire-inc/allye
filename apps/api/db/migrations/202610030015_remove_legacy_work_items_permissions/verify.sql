-- 202610030015_remove_legacy_work_items_permissions: runs after the post phase of this folder,
-- inside a rolled-back transaction. Must RAISE on failure.
DO $$
DECLARE
  remaining bigint;
BEGIN
  SELECT count(*) INTO remaining
    FROM public.access_group_permissions
   WHERE module::text IN ('work_items', 'boards');
  IF remaining > 0 THEN
    RAISE EXCEPTION 'remove_legacy_work_items_permissions verify: % access_group_permissions rows still use work_items/boards', remaining;
  END IF;

  IF to_regclass('allye_ops.removed_access_group_permissions') IS NULL THEN
    RAISE EXCEPTION 'remove_legacy_work_items_permissions verify: allye_ops.removed_access_group_permissions is missing';
  END IF;
END
$$;
