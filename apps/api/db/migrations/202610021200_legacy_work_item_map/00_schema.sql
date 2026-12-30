-- 202610021200_legacy_work_item_map: phase pre (own transaction, before the deploy).
-- Bookkeeping tables of the one-off Work Items → Projects migration (scripts/migrate-work-items.ts).
-- Lives in allye_ops (not exposed by PostgREST, no grants to anon/authenticated). Additive only:
-- no existing table or enum is touched. Approval/activity source "migration" needs no DDL:
-- spec_approvals.source is VARCHAR(10) and activity source lives in metadata JSONB.

CREATE SCHEMA IF NOT EXISTS allye_ops;
REVOKE ALL ON SCHEMA allye_ops FROM PUBLIC;

-- One row per legacy work item processed by an apply run (migrated or skipped).
CREATE TABLE IF NOT EXISTS allye_ops.legacy_work_item_map (
  work_item_id  TEXT PRIMARY KEY,
  legacy_key    VARCHAR(20) NOT NULL,
  tenant_id     TEXT NOT NULL,
  team_id       TEXT NOT NULL,
  target_type   VARCHAR(16) NOT NULL,
  target_id     TEXT,
  target_key    VARCHAR(24),
  skip_reason   VARCHAR(40),
  run_id        UUID NOT NULL,
  migrated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  content_hash  CHAR(64) NOT NULL,
  snapshot      JSONB NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT legacy_work_item_map_target_type_check
    CHECK (target_type IN ('epic', 'spec', 'spec_section', 'task', 'skipped')),
  CONSTRAINT legacy_work_item_map_target_check
    CHECK ((target_type = 'skipped' AND target_id IS NULL AND skip_reason IS NOT NULL)
        OR (target_type <> 'skipped' AND target_id IS NOT NULL AND target_key IS NOT NULL))
);

-- API fallback lookup: GET /epics|specs|tasks/<legacy key>.
CREATE UNIQUE INDEX IF NOT EXISTS legacy_work_item_map_tenant_key_idx
  ON allye_ops.legacy_work_item_map (tenant_id, legacy_key);
CREATE INDEX IF NOT EXISTS legacy_work_item_map_run_idx
  ON allye_ops.legacy_work_item_map (run_id);
CREATE INDEX IF NOT EXISTS legacy_work_item_map_team_idx
  ON allye_ops.legacy_work_item_map (team_id);

-- One row per apply run (rollback needs the projects a run created).
CREATE TABLE IF NOT EXISTS allye_ops.legacy_migration_runs (
  run_id               UUID PRIMARY KEY,
  mode                 VARCHAR(16) NOT NULL,
  scope                JSONB NOT NULL DEFAULT '{}'::jsonb,
  status               VARCHAR(16) NOT NULL DEFAULT 'running',
  created_project_ids  TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  summary              JSONB,
  started_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at          TIMESTAMPTZ
);

REVOKE ALL ON TABLE allye_ops.legacy_work_item_map FROM PUBLIC;
REVOKE ALL ON TABLE allye_ops.legacy_migration_runs FROM PUBLIC;
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON TABLE allye_ops.legacy_work_item_map FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON TABLE allye_ops.legacy_migration_runs FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;
