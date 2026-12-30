-- 202610012259_projects_module: phase post (after the new build answers /health).
-- D-15: mirror every access group's work_items grants to the new projects module (same actions,
-- same is_granted), for ALL groups. Runs in post because the old build's Prisma client cannot
-- deserialize module = 'projects' (it would break permission loading for every affected user).
-- Idempotent: ON CONFLICT DO NOTHING keeps any projects row that already exists (e.g. Admin groups
-- of tenants created by the new build, or grants edited by an admin before this ran).
-- Safe to arrive late: until it runs, existing users simply do not see the Projects module.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum
     WHERE enumtypid = 'public."ClientModule"'::regtype AND enumlabel = 'projects'
  ) THEN
    RAISE EXCEPTION 'projects_module precondition failed: ClientModule label projects is missing (00_enums.sql not applied)';
  END IF;
END
$$;

INSERT INTO public.access_group_permissions (id, group_id, module, action, is_granted, created_at)
SELECT gen_random_uuid()::text,
       wi.group_id,
       'projects'::public."ClientModule",
       wi.action,
       wi.is_granted,
       CURRENT_TIMESTAMP
  FROM public.access_group_permissions wi
 WHERE wi.module = 'work_items'::public."ClientModule"
ON CONFLICT (group_id, module, action) DO NOTHING;
