-- TEMA-2150 simplified lifecycle snapshot. Inspection-only; do not apply in this execution.
-- Runtime, distribution, evidence and publication tables are intentionally absent.
CREATE TYPE "SkillRevisionStatus" AS ENUM ('draft', 'in_review', 'rejected', 'approved');
CREATE TYPE "SkillOriginKind" AS ENUM ('manual', 'local_file', 'github', 'skillssh', 'legacy_marketplace');

ALTER TABLE "skills" ADD COLUMN "approved_revision_id" TEXT;

CREATE TABLE "skill_revisions" (
  "id" TEXT PRIMARY KEY,
  "skill_id" TEXT NOT NULL REFERENCES "skills"("id") ON DELETE RESTRICT,
  "revision_number" INTEGER NOT NULL,
  "name" VARCHAR(80) NOT NULL,
  "description" VARCHAR(500),
  "content" TEXT NOT NULL,
  "category" "SkillCategory" NOT NULL,
  "version" VARCHAR(20) NOT NULL DEFAULT '1.0',
  "supported_agents" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "status" "SkillRevisionStatus" NOT NULL DEFAULT 'draft',
  "content_digest" VARCHAR(64) NOT NULL,
  "origin_kind" "SkillOriginKind" NOT NULL DEFAULT 'manual',
  "source_repo" VARCHAR(255),
  "source_path" VARCHAR(500),
  "source_branch" VARCHAR(255),
  "source_commit" VARCHAR(40),
  "source_url" VARCHAR(500),
  "imported_at" TIMESTAMP(3),
  "created_by" TEXT NOT NULL,
  "submitted_at" TIMESTAMP(3),
  "reviewed_at" TIMESTAMP(3),
  "reviewer_id" TEXT,
  "rejection_reason" VARCHAR(1000),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "skill_revisions_skill_id_revision_number_key" UNIQUE ("skill_id", "revision_number"),
  CONSTRAINT "skill_revisions_id_skill_id_key" UNIQUE ("id", "skill_id")
);

-- The composite FK prevents a skill from pointing at another skill's revision.
ALTER TABLE "skills"
  ADD CONSTRAINT "skills_approved_revision_id_skill_id_fkey"
  FOREIGN KEY ("approved_revision_id", "id")
  REFERENCES "skill_revisions"("id", "skill_id") ON DELETE RESTRICT;

-- The FK cannot encode the revision status, so enforce the approved half of
-- the pointer invariant at the persistence boundary as well.
CREATE OR REPLACE FUNCTION enforce_skill_approved_revision()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  revision_skill_id TEXT;
  revision_status "SkillRevisionStatus";
BEGIN
  IF NEW.approved_revision_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT skill_id, status INTO revision_skill_id, revision_status
  FROM skill_revisions
  WHERE id = NEW.approved_revision_id;

  IF revision_skill_id IS NULL THEN
    RAISE EXCEPTION 'approved_revision_id must reference an existing revision';
  END IF;
  IF revision_skill_id <> NEW.id THEN
    RAISE EXCEPTION 'approved_revision_id must reference a revision of the same skill';
  END IF;
  IF revision_status <> 'approved' THEN
    RAISE EXCEPTION 'approved_revision_id must reference an approved revision';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER skills_approved_revision_invariant
BEFORE INSERT OR UPDATE OF approved_revision_id ON "skills"
FOR EACH ROW EXECUTE FUNCTION enforce_skill_approved_revision();

CREATE OR REPLACE FUNCTION enforce_approved_revision_status()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status <> 'approved' AND EXISTS (
    SELECT 1 FROM "skills" WHERE approved_revision_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'a current approved revision cannot leave approved status';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER skill_revision_approved_status_invariant
BEFORE UPDATE OF status ON "skill_revisions"
FOR EACH ROW EXECUTE FUNCTION enforce_approved_revision_status();

-- SkillRevision is append-only once it leaves draft. The service enforces the
-- same state machine, but this trigger protects direct SQL and other writers.
-- A draft may be edited; submitting/reviewing may only change lifecycle audit
-- fields (and the approved version). Rejected rows are never changed in place:
-- reopening inserts a new draft row.
CREATE OR REPLACE FUNCTION enforce_skill_revision_integrity()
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

  -- Lifecycle transitions cannot rewrite the revision payload or provenance.
  IF NEW.skill_id IS DISTINCT FROM OLD.skill_id OR
     NEW.revision_number IS DISTINCT FROM OLD.revision_number OR
     NEW.name IS DISTINCT FROM OLD.name OR
     NEW.description IS DISTINCT FROM OLD.description OR
     NEW.content IS DISTINCT FROM OLD.content OR
     NEW.category IS DISTINCT FROM OLD.category OR
     (NEW.version IS DISTINCT FROM OLD.version AND NEW.status <> 'approved') OR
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

CREATE TRIGGER skill_revision_immutability
BEFORE INSERT OR UPDATE OR DELETE ON "skill_revisions"
FOR EACH ROW EXECUTE FUNCTION enforce_skill_revision_integrity();

CREATE INDEX "skills_approved_revision_id_idx" ON "skills" ("approved_revision_id");
CREATE INDEX "skill_revisions_skill_id_status_idx" ON "skill_revisions" ("skill_id", "status");
CREATE INDEX "skill_revisions_content_digest_idx" ON "skill_revisions" ("content_digest");

-- Rollout must reconcile existing rows into draft revisions first. Approval is
-- explicit and only then may approved_revision_id be populated.
