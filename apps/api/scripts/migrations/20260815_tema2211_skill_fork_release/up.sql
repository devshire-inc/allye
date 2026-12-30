-- TEMA-2211: pin new forks to the exact immutable source SkillRevision.
-- Nullable by design: legacy forks without reliable provenance are not backfilled.
ALTER TABLE "skills"
  ADD COLUMN "forked_from_revision_id" TEXT;

ALTER TABLE "skills"
  ADD CONSTRAINT "skills_forked_from_revision_id_fkey"
  FOREIGN KEY ("forked_from_revision_id")
  REFERENCES "skill_revisions"("id")
  ON DELETE RESTRICT;

CREATE INDEX "skills_forked_from_revision_id_idx"
  ON "skills" ("forked_from_revision_id");
