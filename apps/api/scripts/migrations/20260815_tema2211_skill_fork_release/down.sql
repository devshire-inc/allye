-- TEMA-2211 rollback: remove only the fork source-release pin structure.
DROP INDEX IF EXISTS "skills_forked_from_revision_id_idx";
ALTER TABLE "skills"
  DROP CONSTRAINT IF EXISTS "skills_forked_from_revision_id_fkey";
ALTER TABLE "skills"
  DROP COLUMN IF EXISTS "forked_from_revision_id";
