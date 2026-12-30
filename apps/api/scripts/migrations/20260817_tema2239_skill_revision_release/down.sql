-- TEMA-2239 rollback artifact. Do not execute without a separately authorized database window.
-- It removes only TEMA-2239-owned constraints/index and restores the exact TEMA-2150 trigger invariant.

BEGIN;

-- TEMA-2240 lifecycle extension is irreversible (enum labels and audit columns).
-- Refuse rollback rather than silently discarding or misrepresenting history.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'skill_revisions' AND column_name = 'changelog') THEN
    RAISE EXCEPTION 'TEMA-2240 rollback is fail-closed: lifecycle extension requires an explicit retention migration';
  END IF;
END;
$$;

DO $$
BEGIN
  IF to_regclass('public.skill_revisions') IS NULL
     OR to_regprocedure('public.enforce_skill_revision_integrity()') IS NULL THEN
    RAISE EXCEPTION 'TEMA-2239 rollback identity guard failed: SkillRevision predecessor objects are missing';
  END IF;
  IF (SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.skill_revisions'::regclass AND conname IN (
    'skill_revisions_version_semver_check', 'skill_revisions_content_digest_sha256_check',
    'skill_revisions_content_lf_check', 'skill_revisions_content_digest_matches_content_check',
    'skill_revisions_skill_id_version_key'
  )) <> 5 OR NOT EXISTS (
    SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'skill_revisions_skill_id_status_version_idx'
  ) THEN
    RAISE EXCEPTION 'TEMA-2239 rollback identity guard failed: expected completed post-up shape is absent';
  END IF;
  IF pg_get_functiondef('public.enforce_skill_revision_integrity()'::regprocedure) NOT LIKE '%OLD.version ~ ''^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$''%'
     OR NOT EXISTS (
       SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.skill_revisions'::regclass
         AND t.tgname = 'skill_revision_immutability'
         AND pg_get_triggerdef(t.oid) LIKE '%EXECUTE FUNCTION enforce_skill_revision_integrity()%'
     ) THEN
    RAISE EXCEPTION 'TEMA-2239 rollback identity guard failed: TEMA-2239 trigger invariant is unexpected';
  END IF;
END;
$$;

DROP INDEX "skill_revisions_skill_id_status_version_idx";
ALTER TABLE public.skill_revisions
  DROP CONSTRAINT skill_revisions_skill_id_version_key,
  DROP CONSTRAINT skill_revisions_content_digest_matches_content_check,
  DROP CONSTRAINT skill_revisions_content_lf_check,
  DROP CONSTRAINT skill_revisions_content_digest_sha256_check,
  DROP CONSTRAINT skill_revisions_version_semver_check;

CREATE OR REPLACE FUNCTION public.enforce_skill_revision_integrity()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'non-draft skill revisions are immutable and cannot be deleted'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'new skill revisions must start in draft'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'draft' AND NEW.status = 'draft' THEN RETURN NEW; END IF;
  IF OLD.status NOT IN ('draft', 'in_review') OR NEW.status NOT IN ('in_review', 'approved', 'rejected')
     OR (OLD.status = 'draft' AND NEW.status <> 'in_review')
     OR (OLD.status = 'in_review' AND NEW.status NOT IN ('approved', 'rejected')) THEN
    RAISE EXCEPTION 'invalid SkillRevision transition: % -> %', OLD.status, NEW.status;
  END IF;
  IF NEW.skill_id IS DISTINCT FROM OLD.skill_id OR NEW.revision_number IS DISTINCT FROM OLD.revision_number
     OR NEW.name IS DISTINCT FROM OLD.name OR NEW.description IS DISTINCT FROM OLD.description
     OR NEW.content IS DISTINCT FROM OLD.content OR NEW.category IS DISTINCT FROM OLD.category
     OR (NEW.version IS DISTINCT FROM OLD.version AND NEW.status <> 'approved')
     OR NEW.supported_agents IS DISTINCT FROM OLD.supported_agents OR NEW.content_digest IS DISTINCT FROM OLD.content_digest
     OR NEW.origin_kind IS DISTINCT FROM OLD.origin_kind OR NEW.source_repo IS DISTINCT FROM OLD.source_repo
     OR NEW.source_path IS DISTINCT FROM OLD.source_path OR NEW.source_branch IS DISTINCT FROM OLD.source_branch
     OR NEW.source_commit IS DISTINCT FROM OLD.source_commit OR NEW.source_url IS DISTINCT FROM OLD.source_url
     OR NEW.imported_at IS DISTINCT FROM OLD.imported_at OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR (NEW.reviewer_id IS DISTINCT FROM OLD.reviewer_id AND OLD.status <> 'in_review') THEN
    RAISE EXCEPTION 'SkillRevision payload and provenance are immutable after draft';
  END IF;
  IF NEW.status = 'rejected' AND NULLIF(BTRIM(NEW.rejection_reason), '') IS NULL THEN
    RAISE EXCEPTION 'rejected SkillRevision requires a rejection reason';
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;
