-- 202610070001_memories_permission: phase post (after the new build answers /health).
-- ALY-36 AC-22 / D-22, least privilege: for each existing access group, grant memories:<action>
-- only where the group already holds documentation_items:<action> with is_granted = true, for
-- action in select/insert/update/delete. A group with no granted documentation rows gets no
-- memories rows (in log mode, a missing row is not a would-deny: AC-22). Groups created by the new
-- build get memories:select from AccessGroupsService.create; Admin groups of new tenants get every
-- action from signup.service.ts / seed.ts (Object.values(ClientModule)).
-- Runs in post because the old build's Prisma client cannot deserialize module = 'memories'
-- (it would break permission loading for every user of a group that gets the row). Every old-build
-- replica must be drained before this runs.
-- Idempotent: ON CONFLICT DO NOTHING keeps any memories row that already exists, including an
-- explicit is_granted = false set by an admin.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum
     WHERE enumtypid = 'public."ClientModule"'::regtype AND enumlabel = 'memories'
  ) THEN
    RAISE EXCEPTION 'memories_permission precondition failed: ClientModule label memories is missing (00_enums.sql not applied)';
  END IF;
END
$$;

INSERT INTO public.access_group_permissions (id, group_id, module, action, is_granted, created_at)
SELECT gen_random_uuid()::text,
       d.group_id,
       'memories'::public."ClientModule",
       d.action,
       true,
       CURRENT_TIMESTAMP
  FROM public.access_group_permissions d
 WHERE d.module = 'documentation_items'::public."ClientModule"
   AND d.is_granted = true
   AND d.action IN ('select'::public."ModuleAction", 'insert'::public."ModuleAction", 'update'::public."ModuleAction", 'delete'::public."ModuleAction")
ON CONFLICT (group_id, module, action) DO NOTHING;
