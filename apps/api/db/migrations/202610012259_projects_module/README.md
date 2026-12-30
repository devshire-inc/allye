# 202610012259_projects_module

The Projects module: projects, epics, specs, tasks, their versions, approvals, anchors and dependencies.

| File | When |
|---|---|
| `00_enums.sql` | pre |
| `10_schema.sql` | pre |
| `20_backfill_permissions.post.sql` | post |
| `down.sql` | by hand only |
| `inventory.sql` | by hand only, read-only counts |
| `verify.sql` | after the files of its phase; fails when the result is not as expected |
