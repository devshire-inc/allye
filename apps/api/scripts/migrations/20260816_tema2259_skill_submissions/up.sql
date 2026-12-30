-- TEMA-2259: persist internal review submissions separately from publication.
-- Reviewed artifact only. Do not execute without a separately authorized
-- database change window.

BEGIN;

DO $$
DECLARE
  expected_labels TEXT[];
  actual_labels TEXT[];
BEGIN
  IF to_regclass('public.skills') IS NULL
     OR to_regclass('public.skill_revisions') IS NULL
     OR to_regclass('public.users') IS NULL
     OR to_regclass('public.tenants') IS NULL
     OR to_regclass('public.teams') IS NULL THEN
    RAISE EXCEPTION 'TEMA-2259 precondition failed: required public Skill tables are missing';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class
    WHERE oid IN (
      to_regclass('public.skills'), to_regclass('public.skill_revisions'),
      to_regclass('public.users'), to_regclass('public.tenants'), to_regclass('public.teams')
    ) AND relkind <> 'r'
  ) THEN
    RAISE EXCEPTION 'TEMA-2259 precondition failed: required objects are not ordinary tables';
  END IF;
  IF to_regtype('public."SkillScope"') IS NULL
     OR to_regtype('public."SkillRevisionStatus"') IS NULL THEN
    RAISE EXCEPTION 'TEMA-2259 precondition failed: required public Skill enums are missing';
  END IF;

  expected_labels := ARRAY['marketplace', 'organization', 'team', 'personal'];
  SELECT array_agg(e.enumlabel ORDER BY e.enumsortorder)
    INTO actual_labels
  FROM pg_enum e
  WHERE e.enumtypid = 'public."SkillScope"'::regtype;
  IF actual_labels IS DISTINCT FROM expected_labels THEN
    RAISE EXCEPTION 'TEMA-2259 identity guard failed: SkillScope labels/order are unexpected';
  END IF;

  expected_labels := ARRAY['draft', 'in_review', 'rejected', 'approved'];
  SELECT array_agg(e.enumlabel ORDER BY e.enumsortorder)
    INTO actual_labels
  FROM pg_enum e
  WHERE e.enumtypid = 'public."SkillRevisionStatus"'::regtype;
  IF actual_labels IS DISTINCT FROM expected_labels THEN
    RAISE EXCEPTION 'TEMA-2259 identity guard failed: SkillRevisionStatus labels/order are unexpected';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (VALUES
      ('skills', 'id', 'text', 'NO'), ('skills', 'scope', 'USER-DEFINED', 'NO'),
      ('skills', 'tenant_id', 'text', 'YES'), ('skills', 'team_id', 'text', 'YES'),
      ('skill_revisions', 'id', 'text', 'NO'), ('skill_revisions', 'skill_id', 'text', 'NO'),
      ('skill_revisions', 'status', 'USER-DEFINED', 'NO'),
      ('skill_revisions', 'name', 'character varying', 'NO'),
      ('skill_revisions', 'content', 'text', 'NO'),
      ('skill_revisions', 'version', 'character varying', 'NO'),
      ('skill_revisions', 'content_digest', 'character varying', 'NO'),
      ('users', 'id', 'text', 'NO'), ('tenants', 'id', 'text', 'NO'),
      ('teams', 'id', 'text', 'NO'), ('teams', 'tenant_id', 'text', 'NO')
    ) AS expected(table_name, column_name, data_type, is_nullable)
    LEFT JOIN information_schema.columns c
      ON c.table_schema = 'public'
     AND c.table_name = expected.table_name
     AND c.column_name = expected.column_name
    WHERE c.column_name IS NULL
       OR c.data_type <> expected.data_type
       OR c.is_nullable <> expected.is_nullable
  ) THEN
    RAISE EXCEPTION 'TEMA-2259 precondition failed: parent column type/nullability shape is unexpected';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'skills' AND column_name = 'scope'
      AND (udt_schema <> 'public' OR udt_name <> 'SkillScope')
  ) OR EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'skill_revisions' AND column_name = 'status'
      AND (udt_schema <> 'public' OR udt_name <> 'SkillRevisionStatus')
  ) THEN
    RAISE EXCEPTION 'TEMA-2259 precondition failed: parent enum column identity is unexpected';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'skill_revisions'
      AND column_name = 'status' AND column_default LIKE '%draft%'
  ) THEN
    RAISE EXCEPTION 'TEMA-2259 precondition failed: SkillRevision draft default is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.skill_revisions'::regclass AND contype = 'u'
      AND conname = 'skill_revisions_id_skill_id_key'
      AND pg_get_constraintdef(oid) LIKE '%UNIQUE (id, skill_id)%'
  ) THEN
    RAISE EXCEPTION 'TEMA-2259 precondition failed: immutable SkillRevision identity constraint is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.skill_revisions'::regclass
      AND confrelid = 'public.skills'::regclass AND contype = 'f'
      AND conname = 'skill_revisions_skill_id_fkey'
  ) THEN
    RAISE EXCEPTION 'TEMA-2259 precondition failed: SkillRevision ownership FK is unexpected';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'skill_revisions_id_skill_id_key'
      AND indexdef LIKE '%(id, skill_id)%'
  ) THEN
    RAISE EXCEPTION 'TEMA-2259 precondition failed: SkillRevision identity index is missing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_type WHERE typnamespace = 'public'::regnamespace AND typname = 'SkillSubmissionStatus')
     OR to_regclass('public.skill_submissions') IS NOT NULL THEN
    RAISE EXCEPTION 'TEMA-2259 identity guard failed: SkillSubmission objects already exist';
  END IF;
END;
$$;

CREATE TYPE public."SkillSubmissionStatus" AS ENUM ('pending', 'approved', 'rejected');

CREATE TABLE public."skill_submissions" (
  "id" TEXT NOT NULL,
  "skill_id" TEXT NOT NULL,
  "revision_id" TEXT NOT NULL,
  "submitter_id" TEXT NOT NULL,
  "decided_by" TEXT,
  "owner_id" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "team_id" TEXT,
  "scope" public."SkillScope" NOT NULL,
  "status" public."SkillSubmissionStatus" NOT NULL DEFAULT 'pending',
  "name" VARCHAR(80) NOT NULL,
  "description" VARCHAR(500),
  "content" TEXT NOT NULL,
  "version" VARCHAR(20) NOT NULL,
  "content_digest" VARCHAR(64) NOT NULL,
  "comment" VARCHAR(2000),
  "decision_comment" VARCHAR(2000),
  "submitted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "decided_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "skill_submissions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "skill_submissions_scope_domain_check"
    CHECK ("scope" IN ('team', 'organization')),
  CONSTRAINT "skill_submissions_skill_id_fkey"
    FOREIGN KEY ("skill_id") REFERENCES public."skills"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "skill_submissions_revision_id_skill_id_fkey"
    FOREIGN KEY ("revision_id", "skill_id") REFERENCES public."skill_revisions"("id", "skill_id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "skill_submissions_submitter_id_fkey"
    FOREIGN KEY ("submitter_id") REFERENCES public."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "skill_submissions_decided_by_fkey"
    FOREIGN KEY ("decided_by") REFERENCES public."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "skill_submissions_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES public."tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "skill_submissions_team_id_fkey"
    FOREIGN KEY ("team_id") REFERENCES public."teams"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "skill_submissions_skill_id_status_idx"
  ON public."skill_submissions" ("skill_id", "status");
CREATE INDEX "skill_submissions_revision_id_status_idx"
  ON public."skill_submissions" ("revision_id", "status");
CREATE INDEX "skill_submissions_submitter_id_status_idx"
  ON public."skill_submissions" ("submitter_id", "status");
CREATE INDEX "skill_submissions_owner_id_scope_status_idx"
  ON public."skill_submissions" ("owner_id", "scope", "status");

CREATE UNIQUE INDEX "skill_submissions_one_pending_per_skill_idx"
  ON public."skill_submissions" ("skill_id")
  WHERE "status" = 'pending';

CREATE FUNCTION public.enforce_skill_submission_invariants()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  skill_scope public."SkillScope";
  skill_tenant_id TEXT;
  skill_team_id TEXT;
  approved_revision_id TEXT;
  revision_status public."SkillRevisionStatus";
  revision_name VARCHAR(80);
  revision_description VARCHAR(500);
  revision_content TEXT;
  revision_version VARCHAR(20);
  revision_digest VARCHAR(64);
BEGIN
  SELECT s."scope", s."tenant_id", s."team_id", s."approved_revision_id",
         r."status", r."name", r."description", r."content", r."version", r."content_digest"
    INTO skill_scope, skill_tenant_id, skill_team_id, approved_revision_id,
         revision_status, revision_name, revision_description, revision_content, revision_version, revision_digest
  FROM public."skills" s
  JOIN public."skill_revisions" r
    ON r."skill_id" = s."id"
   AND r."id" = NEW."revision_id"
  WHERE s."id" = NEW."skill_id";

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SkillSubmission identity does not match a SkillRevision of the Skill';
  END IF;
  IF skill_scope = 'team' AND NOT EXISTS (
    SELECT 1 FROM public."teams" t
    WHERE t."id" = skill_team_id AND t."tenant_id" = skill_tenant_id
  ) THEN
    RAISE EXCEPTION 'Skill team container does not belong to Skill tenant';
  END IF;
  IF skill_scope NOT IN ('team', 'organization')
     OR NEW."scope" IS DISTINCT FROM skill_scope
     OR NEW."tenant_id" IS DISTINCT FROM skill_tenant_id
     OR NEW."team_id" IS DISTINCT FROM skill_team_id
     OR NEW."owner_id" IS DISTINCT FROM (CASE WHEN skill_scope = 'team' THEN skill_team_id ELSE skill_tenant_id END) THEN
    RAISE EXCEPTION 'SkillSubmission scope/container does not match Skill';
  END IF;
  IF NEW."name" IS DISTINCT FROM revision_name
     OR NEW."description" IS DISTINCT FROM revision_description
     OR NEW."content" IS DISTINCT FROM revision_content
     OR NEW."content_digest" IS DISTINCT FROM revision_digest
     OR NEW."version" IS DISTINCT FROM revision_version THEN
    RAISE EXCEPTION 'SkillSubmission snapshot does not match SkillRevision';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW."status" = 'pending' AND revision_status <> 'draft' THEN
      RAISE EXCEPTION 'pending SkillSubmission must reference a draft revision';
    END IF;
    IF NEW."status" = 'pending'
       AND (NEW."decided_by" IS NOT NULL OR NEW."decided_at" IS NOT NULL OR NEW."decision_comment" IS NOT NULL) THEN
      RAISE EXCEPTION 'pending SkillSubmission cannot have decision metadata';
    END IF;
    IF NEW."status" = 'rejected'
       AND (NEW."decided_by" IS NULL OR NEW."decided_at" IS NULL OR NULLIF(btrim(NEW."decision_comment"), '') IS NULL) THEN
      RAISE EXCEPTION 'rejected SkillSubmission requires decision actor, timestamp and reason';
    END IF;
    IF NEW."status" = 'approved'
       AND (NEW."decided_by" IS NULL OR NEW."decided_at" IS NULL
         OR revision_status <> 'approved' OR approved_revision_id IS DISTINCT FROM NEW."revision_id") THEN
      RAISE EXCEPTION 'approved SkillSubmission requires an approved current revision and decision metadata';
    END IF;
    IF NEW."status" = 'rejected' AND revision_status <> 'rejected' THEN
      RAISE EXCEPTION 'rejected SkillSubmission must reference a rejected revision';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW."created_at" IS DISTINCT FROM OLD."created_at"
     OR NEW."submitted_at" IS DISTINCT FROM OLD."submitted_at"
     OR NEW."skill_id" IS DISTINCT FROM OLD."skill_id"
     OR NEW."revision_id" IS DISTINCT FROM OLD."revision_id"
     OR NEW."submitter_id" IS DISTINCT FROM OLD."submitter_id"
     OR NEW."owner_id" IS DISTINCT FROM OLD."owner_id"
     OR NEW."tenant_id" IS DISTINCT FROM OLD."tenant_id"
     OR NEW."team_id" IS DISTINCT FROM OLD."team_id"
     OR NEW."scope" IS DISTINCT FROM OLD."scope"
     OR NEW."name" IS DISTINCT FROM OLD."name"
     OR NEW."description" IS DISTINCT FROM OLD."description"
     OR NEW."content" IS DISTINCT FROM OLD."content"
     OR NEW."content_digest" IS DISTINCT FROM OLD."content_digest" THEN
    RAISE EXCEPTION 'SkillSubmission release snapshot is immutable';
  END IF;

  IF OLD."status" <> 'pending' THEN
    IF NEW."status" IS DISTINCT FROM OLD."status"
       OR NEW."version" IS DISTINCT FROM OLD."version"
       OR NEW."comment" IS DISTINCT FROM OLD."comment"
       OR NEW."decision_comment" IS DISTINCT FROM OLD."decision_comment"
       OR NEW."decided_by" IS DISTINCT FROM OLD."decided_by"
       OR NEW."decided_at" IS DISTINCT FROM OLD."decided_at"
       OR NEW."updated_at" IS DISTINCT FROM OLD."updated_at" THEN
      RAISE EXCEPTION 'decided SkillSubmission is immutable';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW."status" NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'invalid SkillSubmission transition';
  END IF;
  IF NEW."decided_by" IS NULL OR NEW."decided_at" IS NULL THEN
    RAISE EXCEPTION 'decided SkillSubmission requires decision actor and timestamp';
  END IF;
  IF NEW."status" = 'rejected' AND NULLIF(btrim(NEW."decision_comment"), '') IS NULL THEN
    RAISE EXCEPTION 'rejected SkillSubmission requires a reason';
  END IF;
  IF NEW."status" = 'rejected' AND NEW."version" IS DISTINCT FROM OLD."version" THEN
    RAISE EXCEPTION 'rejected SkillSubmission cannot change release version';
  END IF;
  IF NEW."status" = 'approved' AND (
       revision_status <> 'approved'
       OR approved_revision_id IS DISTINCT FROM NEW."revision_id"
       OR NEW."version" IS DISTINCT FROM revision_version
     ) THEN
    RAISE EXCEPTION 'approved SkillSubmission must reference the approved current revision';
  END IF;
  IF NEW."status" = 'rejected' AND revision_status <> 'rejected' THEN
    RAISE EXCEPTION 'rejected SkillSubmission must reference a rejected revision';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER skill_submission_invariants
BEFORE INSERT OR UPDATE ON public."skill_submissions"
FOR EACH ROW EXECUTE FUNCTION public.enforce_skill_submission_invariants();

COMMIT;
