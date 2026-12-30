-- 202610070001_memories_permission: runs after each phase of this folder, inside a rolled-back
-- transaction. Must RAISE on failure.
DO $$
DECLARE
  missing text;
BEGIN
  -- Enum label (00_enums.sql)
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum
     WHERE enumtypid = 'public."ClientModule"'::regtype AND enumlabel = 'memories'
  ) THEN
    RAISE EXCEPTION 'memories_permission verify: ClientModule label memories is missing';
  END IF;

  -- Backfill (post): once any memories row exists, every granted documentation_items:<action>
  -- (select/insert/update/delete) must have a memories:<action> counterpart in the same group.
  -- is_granted of the memories row is not compared: admins may revoke it after the backfill.
  IF EXISTS (SELECT 1 FROM public.access_group_permissions WHERE module::text = 'memories') THEN
    SELECT string_agg(d.group_id || ':' || d.action::text, ', ') INTO missing
      FROM public.access_group_permissions d
     WHERE d.module::text = 'documentation_items'
       AND d.is_granted = true
       AND d.action::text IN ('select', 'insert', 'update', 'delete')
       AND NOT EXISTS (
         SELECT 1 FROM public.access_group_permissions m
          WHERE m.group_id = d.group_id AND m.module::text = 'memories' AND m.action = d.action);
    IF missing IS NOT NULL THEN
      RAISE EXCEPTION 'memories_permission verify: groups without mirrored memories grants: %', missing;
    END IF;
  END IF;
END
$$;
