-- 202610012259_projects_module: phase pre (own transaction, before the deploy).
-- Adds the labels the Projects module needs to EXISTING enums. Labels added here are only used by
-- later files (10_schema.sql does not use them; rows with module = 'projects' are written by the
-- post-phase backfill), because PostgreSQL rejects using a label in the transaction that added it.
-- ADD VALUE IF NOT EXISTS keeps the file safe if a label was already added out of band.
-- Labels added to existing enums cannot be removed (see down.sql).

DO $$
BEGIN
  IF to_regtype('public."ClientModule"') IS NULL
     OR to_regtype('public."ActivityEntityType"') IS NULL
     OR to_regtype('public."ActivityEventType"') IS NULL THEN
    RAISE EXCEPTION 'projects_module precondition failed: ClientModule / ActivityEntityType / ActivityEventType enum is missing';
  END IF;

  -- Label guards: the enums must still contain the labels develop's schema expects, so new labels
  -- are appended after them (Prisma compares enum labels with schema.prisma).
  IF EXISTS (
    SELECT 1
      FROM unnest(ARRAY['documentation_items','work_items','boards','access_management','api_catalog',
                        'audit','organization','skills','analytics']) AS expected(label)
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_enum e
        WHERE e.enumtypid = 'public."ClientModule"'::regtype AND e.enumlabel = expected.label)
  ) THEN
    RAISE EXCEPTION 'projects_module label guard failed: ClientModule is missing expected labels';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM unnest(ARRAY['work_item','document']) AS expected(label)
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_enum e
        WHERE e.enumtypid = 'public."ActivityEntityType"'::regtype AND e.enumlabel = expected.label)
  ) THEN
    RAISE EXCEPTION 'projects_module label guard failed: ActivityEntityType is missing expected labels';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM unnest(ARRAY['created','status_changed','comment_added','comment_updated','comment_deleted']) AS expected(label)
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_enum e
        WHERE e.enumtypid = 'public."ActivityEventType"'::regtype AND e.enumlabel = expected.label)
  ) THEN
    RAISE EXCEPTION 'projects_module label guard failed: ActivityEventType is missing expected labels';
  END IF;
END
$$;

ALTER TYPE public."ClientModule" ADD VALUE IF NOT EXISTS 'projects';

ALTER TYPE public."ActivityEntityType" ADD VALUE IF NOT EXISTS 'project';
ALTER TYPE public."ActivityEntityType" ADD VALUE IF NOT EXISTS 'epic';
ALTER TYPE public."ActivityEntityType" ADD VALUE IF NOT EXISTS 'spec';
ALTER TYPE public."ActivityEntityType" ADD VALUE IF NOT EXISTS 'task';

ALTER TYPE public."ActivityEventType" ADD VALUE IF NOT EXISTS 'version_created';
ALTER TYPE public."ActivityEventType" ADD VALUE IF NOT EXISTS 'submitted_for_review';
ALTER TYPE public."ActivityEventType" ADD VALUE IF NOT EXISTS 'approval_added';
ALTER TYPE public."ActivityEventType" ADD VALUE IF NOT EXISTS 'approval_removed';
ALTER TYPE public."ActivityEventType" ADD VALUE IF NOT EXISTS 'reviewer_added';
ALTER TYPE public."ActivityEventType" ADD VALUE IF NOT EXISTS 'reviewer_removed';
ALTER TYPE public."ActivityEventType" ADD VALUE IF NOT EXISTS 'refs_changed';
ALTER TYPE public."ActivityEventType" ADD VALUE IF NOT EXISTS 'files_changed';
ALTER TYPE public."ActivityEventType" ADD VALUE IF NOT EXISTS 'dependency_added';
ALTER TYPE public."ActivityEventType" ADD VALUE IF NOT EXISTS 'dependency_removed';
ALTER TYPE public."ActivityEventType" ADD VALUE IF NOT EXISTS 'app_linked';
ALTER TYPE public."ActivityEventType" ADD VALUE IF NOT EXISTS 'app_unlinked';
