-- 202610021200_legacy_work_item_map: manual rollback only, never run by CI.
-- Run only after every migration run was rolled back (npm run migrate:work-items -- rollback --run-id <id>)
-- or when the migrated Projects data is being discarded: without the map, legacy keys stop resolving
-- in GET /epics|specs|tasks/:idOrKey and rollback by run id is no longer possible.
DROP TABLE IF EXISTS allye_ops.legacy_work_item_map;
DROP TABLE IF EXISTS allye_ops.legacy_migration_runs;
