-- TEMA-2165 inspection-only migration. DO NOT APPLY during executor work.
-- SkillRevision.id is the sole canonical release/artifact identity.
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS skill_revision_artifacts (
  revision_id TEXT PRIMARY KEY REFERENCES skill_revisions(id) ON DELETE RESTRICT,
  package_digest VARCHAR(64) NOT NULL,
  manifest JSONB NOT NULL,
  origin JSONB,
  license VARCHAR(255),
  compatibility JSONB,
  validation_result JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS skill_revision_artifacts_package_digest_idx ON skill_revision_artifacts(package_digest);

CREATE TABLE IF NOT EXISTS skill_revision_artifact_files (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  revision_id TEXT NOT NULL REFERENCES skill_revision_artifacts(revision_id) ON DELETE RESTRICT,
  path VARCHAR(1000) NOT NULL,
  content BYTEA NOT NULL,
  byte_length INTEGER NOT NULL,
  sha256 VARCHAR(64) NOT NULL,
  kind VARCHAR(20) NOT NULL DEFAULT 'file',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(revision_id, path)
);
CREATE INDEX IF NOT EXISTS skill_revision_artifact_files_revision_idx ON skill_revision_artifact_files(revision_id);

-- Backfill exactly the same normalized, minimum SKILL.md package constructed
-- by createLegacyCanonicalSkillPackage(): canonical frontmatter + legacy body.
-- One CTE statement owns both inserts, so source cannot escape its scope.
WITH legacy AS (
  SELECT
    id,
    convert_to(replace(replace(content, E'\r\n', E'\n'), E'\r', E'\n'), 'UTF8') AS body,
    COALESCE(NULLIF(regexp_replace(regexp_replace(lower(COALESCE(name, 'legacy-skill')), '[^a-z0-9]+', '-', 'g'), '(^-|-$)', '', 'g'), ''), 'legacy-skill') AS canonical_name,
    COALESCE(NULLIF(trim(replace(replace(COALESCE(description, 'Legacy Markdown skill'), E'\r\n', ' '), E'\r', ' ')), ''), 'Legacy Markdown skill') AS canonical_description,
    origin_kind,
    source_url,
    supported_agents
  FROM skill_revisions
), source AS (
  SELECT
    id,
    convert_to('---' || E'\n' || 'name: ' || canonical_name || E'\n' || 'description: ' || to_json(canonical_description)::text || E'\n---' || E'\n\n', 'UTF8') || body AS bytes,
    jsonb_build_object('kind', origin_kind::text, 'url', source_url) AS origin,
    jsonb_build_object('agents', supported_agents) AS compatibility
  FROM legacy
), artifacts AS (
  INSERT INTO skill_revision_artifacts (revision_id, package_digest, manifest, origin, compatibility, validation_result)
  SELECT
    id,
    encode(digest(convert_to('SKILL.md', 'UTF8') || decode('00', 'hex') || bytes || decode('00', 'hex'), 'sha256'), 'hex'),
    jsonb_build_object('files', jsonb_build_array(jsonb_build_object('path', 'SKILL.md', 'bytes', octet_length(bytes), 'sha256', encode(digest(bytes, 'sha256'), 'hex'))), 'sha256', encode(digest(convert_to('SKILL.md', 'UTF8') || decode('00', 'hex') || bytes || decode('00', 'hex'), 'sha256'), 'hex')),
    origin,
    compatibility,
    jsonb_build_object('contractVersion', '1.0', 'valid', true, 'issues', jsonb_build_array())
  FROM source
  ON CONFLICT (revision_id) DO NOTHING
  RETURNING revision_id
)
INSERT INTO skill_revision_artifact_files (revision_id, path, content, byte_length, sha256, kind)
SELECT id, 'SKILL.md', bytes, octet_length(bytes), encode(digest(bytes, 'sha256'), 'hex'), 'file'
FROM source
ON CONFLICT (revision_id, path) DO NOTHING;

-- Artifact snapshots are append-only. New revisions create a new row; no
-- update/delete path may rewrite or erase a release package.
CREATE OR REPLACE FUNCTION prevent_skill_revision_artifact_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'SkillRevision artifacts are immutable';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS skill_revision_artifact_immutable ON skill_revision_artifacts;
CREATE TRIGGER skill_revision_artifact_immutable
  BEFORE UPDATE OR DELETE ON skill_revision_artifacts
  FOR EACH ROW EXECUTE FUNCTION prevent_skill_revision_artifact_mutation();
DROP TRIGGER IF EXISTS skill_revision_artifact_file_immutable ON skill_revision_artifact_files;
CREATE TRIGGER skill_revision_artifact_file_immutable
  BEFORE UPDATE OR DELETE ON skill_revision_artifact_files
  FOR EACH ROW EXECUTE FUNCTION prevent_skill_revision_artifact_mutation();

COMMIT;
