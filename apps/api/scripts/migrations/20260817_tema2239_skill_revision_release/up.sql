-- TEMA-2239: make SkillRevision the sole canonical immutable release identity.
-- INSPECTION-ONLY ARTIFACT. Do not execute this artifact in the Executor flow.
-- It is intentionally not a Prisma migration and must be reviewed/applied only
-- in an explicitly authorized database change window.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.skills') IS NULL
     OR to_regclass('public.skill_revisions') IS NULL THEN
    RAISE EXCEPTION 'TEMA-2239 precondition failed: Skill and SkillRevision tables are required';
  END IF;
  IF to_regtype('public."SkillScope"') IS NULL
     OR to_regtype('public."SkillRevisionStatus"') IS NULL
     OR (to_regprocedure('public.digest(bytea,text)') IS NULL
         AND to_regprocedure('extensions.digest(bytea,text)') IS NULL) THEN
    RAISE EXCEPTION 'TEMA-2239 precondition failed: canonical Skill enums and pgcrypto digest are required';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.skill_revisions'::regclass
      AND conname = 'skill_revisions_id_skill_id_key'
      AND contype = 'u'
  ) THEN
    RAISE EXCEPTION 'TEMA-2239 precondition failed: SkillRevision identity constraint is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.skills'::regclass
      AND conname = 'skills_approved_revision_id_skill_id_fkey'
      AND contype = 'f'
  ) THEN
    RAISE EXCEPTION 'TEMA-2239 precondition failed: approved_revision_id must remain the sole official pointer';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.skill_revisions'::regclass
      AND conname IN (
        'skill_revisions_version_semver_check', 'skill_revisions_content_digest_sha256_check',
        'skill_revisions_content_lf_check', 'skill_revisions_content_digest_matches_content_check',
        'skill_revisions_skill_id_version_key'
      )
  ) OR EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'skill_revisions_skill_id_status_version_idx'
  ) THEN
    RAISE EXCEPTION 'TEMA-2239 precondition failed: artifact is already applied or partially applied';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    WHERE t.tgrelid = 'public.skill_revisions'::regclass
      AND t.tgname = 'skill_revision_immutability'
      AND pg_get_triggerdef(t.oid) LIKE '%BEFORE INSERT%'
      AND pg_get_triggerdef(t.oid) LIKE '%DELETE%'
      AND pg_get_triggerdef(t.oid) LIKE '%UPDATE%'
      AND pg_get_triggerdef(t.oid) LIKE '%EXECUTE FUNCTION enforce_skill_revision_integrity()%'
  ) OR pg_get_functiondef('public.enforce_skill_revision_integrity()'::regprocedure) NOT LIKE '%NEW.version IS DISTINCT FROM OLD.version AND NEW.status <> ''approved''%' THEN
    RAISE EXCEPTION 'TEMA-2239 precondition failed: predecessor SkillRevision immutability trigger/function is unexpected';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.skill_revisions r
    WHERE position(E'\r' IN r.content) <> 0
       OR r.content_digest !~ '^[0-9a-f]{64}$'
       OR r.content_digest <> encode(digest(convert_to(r.content, 'UTF8'), 'sha256'), 'hex')
  ) THEN
    RAISE EXCEPTION 'TEMA-2239 precondition failed: existing revision content or digest is not canonical';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.skill_revisions r
    WHERE r.version !~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
      AND r.version !~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-((0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'
  ) THEN
    RAISE EXCEPTION 'TEMA-2239 precondition failed: existing revision version is not SemVer';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.skills s
    WHERE s."scope" <> 'marketplace'
      AND NOT EXISTS (SELECT 1 FROM public.skill_revisions r WHERE r.skill_id = s.id)
      AND s.version !~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
      AND s.version !~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-((0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'
  ) THEN
    RAISE EXCEPTION 'TEMA-2239 precondition failed: internal legacy Skill version is not SemVer';
  END IF;
END;
$$;

-- Idempotent internal-only backfill. It creates one canonical draft only for
-- internal Skills that predate lifecycle persistence. Marketplace rows are
-- deliberately excluded and no owner/author/ranking data is changed.
INSERT INTO public.skill_revisions (
  id, skill_id, revision_number, name, description, content, category, version,
  supported_agents, status, content_digest, origin_kind, source_repo, source_path,
  source_commit, source_url, imported_at, created_by, created_at, updated_at
)
SELECT
  gen_random_uuid()::text,
  s.id,
  1,
  s.name,
  s.description,
  regexp_replace(s.content, E'\r\n?', E'\n', 'g'),
  s.category,
  CASE
    WHEN s.version ~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' THEN s.version || '.0'
    ELSE s.version
  END,
  s.supported_agents,
  'draft'::public."SkillRevisionStatus",
  encode(digest(convert_to(regexp_replace(s.content, E'\r\n?', E'\n', 'g'), 'UTF8'), 'sha256'), 'hex'),
  CASE WHEN s.source_type = 'github' THEN 'github'::public."SkillOriginKind" ELSE 'manual'::public."SkillOriginKind" END,
  s.source_repo,
  s.source_path,
  s.source_commit,
  s.source_url,
  s.imported_at,
  s.author_id,
  s.created_at,
  s.updated_at
FROM public.skills s
WHERE s."scope" <> 'marketplace'
  AND NOT EXISTS (
    SELECT 1 FROM public.skill_revisions r WHERE r.skill_id = s.id
  )
ON CONFLICT ("skill_id", "revision_number") DO NOTHING;

-- The lifecycle introduced two-component legacy versions. Canonicalize them
-- deterministically before uniqueness is installed. A conflicting existing
-- canonical version is stopped rather than guessed or overwritten.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.skill_revisions r
    GROUP BY r.skill_id,
      CASE WHEN r.version ~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' THEN r.version || '.0' ELSE r.version END
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'TEMA-2239 precondition failed: canonical SkillRevision version would be duplicated';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.skill_revisions legacy
    JOIN public.skill_revisions canonical
      ON canonical.skill_id = legacy.skill_id
     AND canonical.version = regexp_replace(legacy.version, '^([0-9]+)\.([0-9]+)$', '\1.\2.0')
     AND canonical.id <> legacy.id
    WHERE legacy.version ~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
  ) THEN
    RAISE EXCEPTION 'TEMA-2239 precondition failed: legacy SemVer normalization collides with an existing release';
  END IF;
END;
$$;

-- This narrow compatibility clause permits the one-time x.y -> x.y.0 rewrite
-- while keeping every published/reviewed snapshot immutable thereafter.
CREATE OR REPLACE FUNCTION public.enforce_skill_revision_integrity()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'non-draft skill revisions are immutable and cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'new skill revisions must start in draft';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'draft' AND NEW.status = 'draft' THEN
    RETURN NEW;
  END IF;

  IF OLD.status NOT IN ('draft', 'in_review') OR
     NEW.status NOT IN ('in_review', 'approved', 'rejected') OR
     (OLD.status = 'draft' AND NEW.status <> 'in_review') OR
     (OLD.status = 'in_review' AND NEW.status NOT IN ('approved', 'rejected')) THEN
    RAISE EXCEPTION 'invalid SkillRevision transition: % -> %', OLD.status, NEW.status;
  END IF;

  IF NEW.skill_id IS DISTINCT FROM OLD.skill_id OR
     NEW.revision_number IS DISTINCT FROM OLD.revision_number OR
     NEW.name IS DISTINCT FROM OLD.name OR
     NEW.description IS DISTINCT FROM OLD.description OR
     NEW.content IS DISTINCT FROM OLD.content OR
     NEW.category IS DISTINCT FROM OLD.category OR
     (NEW.version IS DISTINCT FROM OLD.version
       AND NEW.status <> 'approved'
       AND NOT (
         OLD.version ~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
         AND NEW.version = OLD.version || '.0'
       )) OR
     NEW.supported_agents IS DISTINCT FROM OLD.supported_agents OR
     NEW.content_digest IS DISTINCT FROM OLD.content_digest OR
     NEW.origin_kind IS DISTINCT FROM OLD.origin_kind OR
     NEW.source_repo IS DISTINCT FROM OLD.source_repo OR
     NEW.source_path IS DISTINCT FROM OLD.source_path OR
     NEW.source_branch IS DISTINCT FROM OLD.source_branch OR
     NEW.source_commit IS DISTINCT FROM OLD.source_commit OR
     NEW.source_url IS DISTINCT FROM OLD.source_url OR
     NEW.imported_at IS DISTINCT FROM OLD.imported_at OR
     NEW.created_by IS DISTINCT FROM OLD.created_by OR
     (NEW.reviewer_id IS DISTINCT FROM OLD.reviewer_id AND OLD.status <> 'in_review') THEN
    RAISE EXCEPTION 'SkillRevision payload and provenance are immutable after draft';
  END IF;

  IF NEW.status = 'rejected' AND NULLIF(BTRIM(NEW.rejection_reason), '') IS NULL THEN
    RAISE EXCEPTION 'rejected SkillRevision requires a rejection reason';
  END IF;

  RETURN NEW;
END;
$$;

UPDATE public.skill_revisions
SET version = version || '.0'
WHERE version ~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$';

ALTER TABLE public.skill_revisions
  ADD CONSTRAINT skill_revisions_version_semver_check
  CHECK (version ~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-((0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'),
  ADD CONSTRAINT skill_revisions_content_digest_sha256_check
  CHECK (content_digest ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT skill_revisions_content_lf_check
  CHECK (position(E'\r' IN content) = 0),
  ADD CONSTRAINT skill_revisions_content_digest_matches_content_check
  CHECK (content_digest = encode(digest(convert_to(content, 'UTF8'), 'sha256'), 'hex')),
  ADD CONSTRAINT skill_revisions_skill_id_version_key
  UNIQUE ("skill_id", "version");

CREATE INDEX skill_revisions_skill_id_status_version_idx
  ON public.skill_revisions (skill_id, status, version);
CREATE INDEX IF NOT EXISTS skill_revisions_content_digest_idx
  ON public.skill_revisions (content_digest);

-- TEMA-2240 extension, inspection-only: canonical revision lifecycle metadata.
-- Fail closed if an authorized rollout did not start from the reviewed v2239 shape.
DO $$
BEGIN
  IF (SELECT array_agg(enumlabel::text ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid = 'public."SkillRevisionStatus"'::regtype)
       IS DISTINCT FROM ARRAY['draft', 'in_review', 'rejected', 'approved']::text[] THEN
    RAISE EXCEPTION 'TEMA-2240 precondition failed: exact initial SkillRevisionStatus labels are required';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'skill_revisions'
    AND column_name IN ('changelog','deprecated_at','deprecated_by','deprecation_reason','revoked_at','revoked_by','revocation_reason')) THEN
    RAISE EXCEPTION 'TEMA-2240 precondition failed: lifecycle extension is already applied or partial';
  END IF;
END;
$$;
ALTER TYPE public."SkillRevisionStatus" ADD VALUE 'deprecated';
ALTER TYPE public."SkillRevisionStatus" ADD VALUE 'revoked';
ALTER TABLE public.skill_revisions
  ADD COLUMN changelog VARCHAR(2000),
  ADD COLUMN deprecated_at TIMESTAMP(3),
  ADD COLUMN deprecated_by TEXT,
  ADD COLUMN deprecation_reason VARCHAR(2000),
  ADD COLUMN revoked_at TIMESTAMP(3),
  ADD COLUMN revoked_by TEXT,
  ADD COLUMN revocation_reason VARCHAR(2000);

-- Sole pointer remains immutable identity, but its canonical revision may be
-- deliberately blocked. Only approved -> deprecated -> revoked is permitted;
-- revoked is terminal and lifecycle writes cannot alter snapshot payload.
CREATE OR REPLACE FUNCTION public.enforce_approved_revision_status()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.skills WHERE approved_revision_id = NEW.id)
     AND NEW.status NOT IN ('approved', 'deprecated', 'revoked') THEN
    RAISE EXCEPTION 'a current approved revision cannot leave the official lifecycle';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.enforce_skill_revision_integrity()
RETURNS trigger LANGUAGE plpgsql AS $$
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
  IF NEW.skill_id IS DISTINCT FROM OLD.skill_id OR NEW.revision_number IS DISTINCT FROM OLD.revision_number
     OR NEW.name IS DISTINCT FROM OLD.name OR NEW.description IS DISTINCT FROM OLD.description
     OR NEW.content IS DISTINCT FROM OLD.content OR NEW.category IS DISTINCT FROM OLD.category
     OR (NEW.version IS DISTINCT FROM OLD.version AND NOT (
       (OLD.status = 'in_review' AND NEW.status = 'approved') OR
       (OLD.status = 'draft' AND NEW.status = 'approved')
     )) OR NEW.supported_agents IS DISTINCT FROM OLD.supported_agents
     OR NEW.content_digest IS DISTINCT FROM OLD.content_digest OR NEW.origin_kind IS DISTINCT FROM OLD.origin_kind
     OR NEW.source_repo IS DISTINCT FROM OLD.source_repo OR NEW.source_path IS DISTINCT FROM OLD.source_path
     OR NEW.source_branch IS DISTINCT FROM OLD.source_branch OR NEW.source_commit IS DISTINCT FROM OLD.source_commit
     OR NEW.source_url IS DISTINCT FROM OLD.source_url OR NEW.imported_at IS DISTINCT FROM OLD.imported_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN RAISE EXCEPTION 'SkillRevision payload and provenance are immutable after draft'; END IF;
  IF OLD.status = 'draft' AND NEW.status = 'approved' THEN
    IF NULLIF(BTRIM(NEW.changelog),'') IS NULL OR NEW.reviewed_at IS NULL OR NEW.reviewer_id IS NULL THEN RAISE EXCEPTION 'published draft requires changelog actor and timestamp'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'draft' AND NEW.status = 'in_review' THEN
    IF NEW.submitted_at IS NULL THEN RAISE EXCEPTION 'in_review SkillRevision requires submitted timestamp'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'in_review' AND NEW.status IN ('approved','rejected') THEN
    IF NEW.status = 'rejected' AND NULLIF(BTRIM(NEW.rejection_reason),'') IS NULL THEN RAISE EXCEPTION 'rejected SkillRevision requires a rejection reason'; END IF;
    IF NEW.reviewed_at IS NULL OR NEW.reviewer_id IS NULL THEN RAISE EXCEPTION 'reviewed SkillRevision requires actor and timestamp'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'approved' AND NEW.status IN ('deprecated','revoked') THEN
    IF NEW.status = 'deprecated' AND (NULLIF(BTRIM(NEW.deprecation_reason),'') IS NULL OR NEW.deprecated_at IS NULL OR NEW.deprecated_by IS NULL) THEN RAISE EXCEPTION 'deprecated SkillRevision requires reason actor and timestamp'; END IF;
    IF NEW.status = 'revoked' AND (NULLIF(BTRIM(NEW.revocation_reason),'') IS NULL OR NEW.revoked_at IS NULL OR NEW.revoked_by IS NULL) THEN RAISE EXCEPTION 'revoked SkillRevision requires reason actor and timestamp'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'deprecated' AND NEW.status = 'revoked' THEN
    IF NULLIF(BTRIM(NEW.revocation_reason),'') IS NULL OR NEW.revoked_at IS NULL OR NEW.revoked_by IS NULL THEN RAISE EXCEPTION 'revoked SkillRevision requires reason actor and timestamp'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'revoked' THEN RAISE EXCEPTION 'revoked SkillRevision is terminal'; END IF;
  RAISE EXCEPTION 'invalid SkillRevision transition: % -> %', OLD.status, NEW.status;
END;
$$;

-- Rollback is intentionally fail-closed: PostgreSQL enum labels are irreversible
-- and lifecycle columns carry audit history. down.sql refuses an extended shape.
COMMIT;
