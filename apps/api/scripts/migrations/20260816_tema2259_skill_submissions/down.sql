-- TEMA-2259 rollback artifact. Reviewed only; do not execute without an
-- explicitly authorized database change window. This rollback is destructive
-- for submission rows and is intentionally fail-closed.

BEGIN;

DO $$
DECLARE
  expected_labels TEXT[];
  actual_labels TEXT[];
  expected_columns TEXT[] := ARRAY[
    'id', 'skill_id', 'revision_id', 'submitter_id', 'decided_by', 'owner_id',
    'tenant_id', 'team_id', 'scope', 'status', 'name', 'description', 'content',
    'version', 'content_digest', 'comment', 'decision_comment', 'submitted_at',
    'decided_at', 'created_at', 'updated_at'
  ];
  actual_columns TEXT[];
BEGIN
  IF to_regclass('public.skill_submissions') IS NULL
     OR to_regtype('public."SkillSubmissionStatus"') IS NULL THEN
    RAISE EXCEPTION 'TEMA-2259 rollback identity guard failed: submission objects are missing';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class
    WHERE oid = to_regclass('public.skill_submissions') AND relkind <> 'r'
  ) THEN
    RAISE EXCEPTION 'TEMA-2259 rollback guard failed: skill_submissions is not an ordinary table';
  END IF;

  expected_labels := ARRAY['pending', 'approved', 'rejected'];
  SELECT array_agg(e.enumlabel ORDER BY e.enumsortorder)
    INTO actual_labels
  FROM pg_enum e
  WHERE e.enumtypid = 'public."SkillSubmissionStatus"'::regtype;
  IF actual_labels IS DISTINCT FROM expected_labels THEN
    RAISE EXCEPTION 'TEMA-2259 rollback identity guard failed: submission status labels/order are unexpected';
  END IF;
  expected_labels := ARRAY['marketplace', 'organization', 'team', 'personal'];
  SELECT array_agg(e.enumlabel ORDER BY e.enumsortorder)
    INTO actual_labels
  FROM pg_enum e
  WHERE e.enumtypid = 'public."SkillScope"'::regtype;
  IF actual_labels IS DISTINCT FROM expected_labels THEN
    RAISE EXCEPTION 'TEMA-2259 rollback identity guard failed: SkillScope labels/order are unexpected';
  END IF;

  SELECT array_agg(c.column_name ORDER BY c.ordinal_position)
    INTO actual_columns
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'skill_submissions';
  IF actual_columns IS DISTINCT FROM expected_columns THEN
    RAISE EXCEPTION 'TEMA-2259 rollback guard failed: submission column shape is unexpected';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'skill_submissions'
      AND column_name = 'status'
      AND (udt_schema <> 'public' OR udt_name <> 'SkillSubmissionStatus'
        OR is_nullable <> 'NO' OR column_default NOT LIKE '%pending%')
  ) OR EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'skill_submissions'
      AND column_name = 'scope'
      AND (udt_schema <> 'public' OR udt_name <> 'SkillScope' OR is_nullable <> 'NO')
  ) THEN
    RAISE EXCEPTION 'TEMA-2259 rollback guard failed: submission enum/default shape is unexpected';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'skill_submissions'
      AND column_name = 'updated_at' AND data_type = 'timestamp without time zone'
      AND is_nullable = 'NO' AND column_default IS NULL
  ) THEN
    RAISE EXCEPTION 'TEMA-2259 rollback guard failed: updated_at shape is unexpected';
  END IF;

  IF (
    SELECT count(*) FROM pg_constraint
    WHERE conrelid = 'public.skill_submissions'::regclass
      AND conname IN (
        'skill_submissions_pkey', 'skill_submissions_scope_domain_check',
        'skill_submissions_skill_id_fkey', 'skill_submissions_revision_id_skill_id_fkey',
        'skill_submissions_submitter_id_fkey', 'skill_submissions_decided_by_fkey',
        'skill_submissions_tenant_id_fkey', 'skill_submissions_team_id_fkey'
      )
  ) <> 8 THEN
    RAISE EXCEPTION 'TEMA-2259 rollback guard failed: submission constraints are unexpected';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.skill_submissions'::regclass
      AND conname = 'skill_submissions_revision_id_skill_id_fkey'
      AND confrelid = 'public.skill_revisions'::regclass
      AND pg_get_constraintdef(oid) LIKE '%FOREIGN KEY (revision_id, skill_id)%'
  ) THEN
    RAISE EXCEPTION 'TEMA-2259 rollback guard failed: release identity FK is unexpected';
  END IF;
  IF (
    SELECT count(*) FROM pg_indexes
    WHERE schemaname = 'public'
      AND indexname IN (
        'skill_submissions_skill_id_status_idx', 'skill_submissions_revision_id_status_idx',
        'skill_submissions_submitter_id_status_idx', 'skill_submissions_owner_id_scope_status_idx',
        'skill_submissions_one_pending_per_skill_idx'
      )
  ) <> 5 THEN
    RAISE EXCEPTION 'TEMA-2259 rollback guard failed: submission indexes are unexpected';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'skill_submissions_one_pending_per_skill_idx'
      AND indexdef LIKE 'CREATE UNIQUE INDEX%'
      AND indexdef LIKE '%ON public.skill_submissions%'
      AND indexdef LIKE '%WHERE status = ''pending''%'
  ) THEN
    RAISE EXCEPTION 'TEMA-2259 rollback guard failed: pending index definition is unexpected';
  END IF;

  IF to_regprocedure('public.enforce_skill_submission_invariants()') IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM pg_proc p
       WHERE p.oid = to_regprocedure('public.enforce_skill_submission_invariants()')
         AND p.prorettype = 'pg_catalog.trigger'::regtype
         AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
         AND p.prosrc LIKE '%SkillSubmission scope/container does not match Skill%'
         AND p.prosrc LIKE '%decided SkillSubmission is immutable%'
     ) THEN
    RAISE EXCEPTION 'TEMA-2259 rollback identity guard failed: invariant function definition is unexpected';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    WHERE t.tgrelid = 'public.skill_submissions'::regclass
      AND t.tgname = 'skill_submission_invariants'
      AND NOT t.tgisinternal
      AND t.tgfoid = to_regprocedure('public.enforce_skill_submission_invariants()')
      AND pg_get_triggerdef(t.oid) LIKE '%BEFORE INSERT OR UPDATE%'
      AND pg_get_triggerdef(t.oid) LIKE '%public.enforce_skill_submission_invariants()%'
  ) THEN
    RAISE EXCEPTION 'TEMA-2259 rollback identity guard failed: invariant trigger definition is unexpected';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.skill_revisions'::regclass
      AND conname = 'skill_revisions_id_skill_id_key'
      AND pg_get_constraintdef(oid) LIKE '%UNIQUE (id, skill_id)%'
  ) THEN
    RAISE EXCEPTION 'TEMA-2259 rollback parent guard failed: SkillRevision identity is unexpected';
  END IF;
END;
$$;

DROP TRIGGER skill_submission_invariants ON public."skill_submissions";
DROP FUNCTION public.enforce_skill_submission_invariants();
DROP INDEX public."skill_submissions_one_pending_per_skill_idx";
DROP INDEX public."skill_submissions_owner_id_scope_status_idx";
DROP INDEX public."skill_submissions_submitter_id_status_idx";
DROP INDEX public."skill_submissions_revision_id_status_idx";
DROP INDEX public."skill_submissions_skill_id_status_idx";
DROP TABLE public."skill_submissions" RESTRICT;
DROP TYPE public."SkillSubmissionStatus" RESTRICT;

COMMIT;
