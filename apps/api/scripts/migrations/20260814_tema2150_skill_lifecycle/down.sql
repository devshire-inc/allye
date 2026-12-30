-- TEMA-2150 rollback snapshot. Inspection-only; do not apply in this execution.
DROP TRIGGER IF EXISTS skills_approved_revision_invariant ON "skills";
DROP TRIGGER IF EXISTS skill_revision_approved_status_invariant ON "skill_revisions";
DROP TRIGGER IF EXISTS skill_revision_immutability ON "skill_revisions";
DROP FUNCTION IF EXISTS enforce_skill_revision_integrity();
DROP FUNCTION IF EXISTS enforce_skill_approved_revision();
DROP FUNCTION IF EXISTS enforce_approved_revision_status();
ALTER TABLE "skills" DROP CONSTRAINT IF EXISTS "skills_approved_revision_id_skill_id_fkey";
ALTER TABLE "skills" DROP CONSTRAINT IF EXISTS "skills_approved_revision_id_fkey";
DROP INDEX IF EXISTS "skills_approved_revision_id_idx";
DROP TABLE IF EXISTS "skill_revisions";
ALTER TABLE "skills" DROP COLUMN IF EXISTS "approved_revision_id";
DROP TYPE IF EXISTS "SkillOriginKind";
DROP TYPE IF EXISTS "SkillRevisionStatus";
