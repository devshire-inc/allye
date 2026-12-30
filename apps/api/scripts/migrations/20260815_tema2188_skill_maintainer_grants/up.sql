-- TEMA-2188: explicit maintainer grants for shared internal skills.
-- Inspection-only in this task; do not apply without an approved rollout.
-- Audit retention policy (Option B): audit rows are retained for the skill
-- lifetime; ON DELETE RESTRICT prohibits hard deletion while they reference it.
-- This policy does not retain events after deletion.
CREATE TYPE "SkillMaintainerGrantAction" AS ENUM ('grant', 'revoke');

CREATE TABLE "skill_maintainer_grants" (
  "id" TEXT PRIMARY KEY,
  "skill_id" TEXT NOT NULL REFERENCES "skills"("id") ON DELETE CASCADE,
  "user_id" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "granted_by" TEXT NOT NULL REFERENCES "users"("id"),
  "revoked_at" TIMESTAMP(3),
  "revoked_by" TEXT REFERENCES "users"("id"),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "skill_maintainer_grants_skill_id_user_id_key" UNIQUE ("skill_id", "user_id")
);

CREATE TABLE "skill_maintainer_grant_audits" (
  "id" TEXT PRIMARY KEY,
  "skill_id" TEXT NOT NULL REFERENCES "skills"("id") ON DELETE RESTRICT,
  "maintainer_user_id" TEXT NOT NULL REFERENCES "users"("id"),
  "actor_user_id" TEXT NOT NULL REFERENCES "users"("id"),
  "action" "SkillMaintainerGrantAction" NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX "skill_maintainer_grants_skill_id_revoked_at_idx"
  ON "skill_maintainer_grants" ("skill_id", "revoked_at");
CREATE INDEX "skill_maintainer_grants_user_id_revoked_at_idx"
  ON "skill_maintainer_grants" ("user_id", "revoked_at");
CREATE INDEX "skill_maintainer_grant_audits_skill_id_created_at_idx"
  ON "skill_maintainer_grant_audits" ("skill_id", "created_at");
CREATE INDEX "skill_maintainer_grant_audits_maintainer_user_id_created_at_idx"
  ON "skill_maintainer_grant_audits" ("maintainer_user_id", "created_at");
