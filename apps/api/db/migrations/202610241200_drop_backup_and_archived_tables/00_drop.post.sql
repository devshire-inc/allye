-- 202610241200_drop_backup_and_archived_tables: phase post (after the new build answers /health).
-- allye:lock-timeout=5s
-- allye:statement-timeout=5min
--
-- ALY-218 (AC-01, AC-02, D-01, D-04): drop the memory v2 backup tables and the 18 allye_ops.archived_*
-- tables flagged by the ALY-97 exposure report. No CASCADE: a dependent object makes the statement fail,
-- the file rolls back and nothing is dropped. Idempotent: IF EXISTS, so a database without them is a no-op.
-- Only the listed names are touched; no other allye_ops table (schema_migrations included) is named here.

DROP TABLE IF EXISTS
  public.backup_memories_pre_memory_v2_20260702,
  public.backup_memory_relations_pre_memory_v2_20260702,
  public.memories_backfill_backup_20260702;

DROP TABLE IF EXISTS
  allye_ops.archived_board_column_statuses,
  allye_ops.archived_board_columns,
  allye_ops.archived_core_documents,
  allye_ops.archived_documentation_items,
  allye_ops.archived_documentation_related_work_items,
  allye_ops.archived_sprints,
  allye_ops.archived_team_statuses,
  allye_ops.archived_team_workflow_configs,
  allye_ops.archived_user_board_favorites,
  allye_ops.archived_user_core_documents,
  allye_ops.archived_work_boards,
  allye_ops.archived_work_item_activity_events,
  allye_ops.archived_work_item_attachments,
  allye_ops.archived_work_item_comments,
  allye_ops.archived_work_items,
  allye_ops.archived_workflow_preset_statuses,
  allye_ops.archived_workflow_presets,
  allye_ops.archived_workflow_statuses;
