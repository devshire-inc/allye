-- TEMA-2188 rollback. Apply only as part of an approved rollback procedure.
DROP TABLE IF EXISTS "skill_maintainer_grant_audits";
DROP TABLE IF EXISTS "skill_maintainer_grants";
DROP TYPE IF EXISTS "SkillMaintainerGrantAction";
