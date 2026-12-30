-- 202610030015_remove_legacy_work_items_permissions: phase post (after the new build answers /health).
-- The Work Items, Boards and Sprints backend was removed (data migrated to Projects by
-- scripts/migrate-work-items.ts). Delete every access group grant of the retired modules
-- work_items and boards so no UI or token lists them any more.
-- Runs in post because the old build still serves those modules until the new build is live.
-- The rows are copied first to allye_ops.removed_access_group_permissions so down.sql can restore
-- them. The ClientModule labels themselves stay until R3 (PostgreSQL cannot drop enum labels in place).
-- Idempotent: the copy skips rows already saved, and a re-run finds nothing left to delete.

CREATE TABLE IF NOT EXISTS allye_ops.removed_access_group_permissions (
  id          text        PRIMARY KEY,
  group_id    text        NOT NULL,
  module      text        NOT NULL,
  action      text        NOT NULL,
  is_granted  boolean     NOT NULL,
  created_at  timestamp(3) NOT NULL,
  removed_at  timestamptz NOT NULL DEFAULT now(),
  migration   text        NOT NULL
);

INSERT INTO allye_ops.removed_access_group_permissions
       (id, group_id, module, action, is_granted, created_at, migration)
SELECT p.id, p.group_id, p.module::text, p.action::text, p.is_granted, p.created_at,
       '202610030015_remove_legacy_work_items_permissions'
  FROM public.access_group_permissions p
 WHERE p.module::text IN ('work_items', 'boards')
ON CONFLICT (id) DO NOTHING;

DELETE FROM public.access_group_permissions
 WHERE module::text IN ('work_items', 'boards');
