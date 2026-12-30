-- 202610031200_drop_legacy_work_items: manual rollback only, never run by CI.
-- Recreates EMPTY legacy structures (enum types, retired enum labels, tables, indexes, foreign keys,
-- documentation_items.related_work_items) exactly as the pre-R3 Prisma schema defined them, so a
-- build from before R3 can boot again. It does NOT restore data: the rows stay in the allye_ops
-- archived_* tables (enum columns as text) and must be copied back by hand if ever needed
-- (description_embedding was never archived). The archives are kept. Requires the vector extension
-- (work_items.description_embedding).

DO $$
BEGIN
  IF to_regclass('public.work_items') IS NOT NULL THEN
    RAISE EXCEPTION 'drop_legacy_work_items down refused: public.work_items already exists';
  END IF;
END
$$;

-- Retired labels back in their original position (not used in this transaction).
ALTER TYPE public."ClientModule" ADD VALUE IF NOT EXISTS 'work_items' BEFORE 'access_management';
ALTER TYPE public."ClientModule" ADD VALUE IF NOT EXISTS 'boards' BEFORE 'access_management';
ALTER TYPE public."ActivityEntityType" ADD VALUE IF NOT EXISTS 'work_item' BEFORE 'document';

CREATE TYPE public."WorkItemType" AS ENUM ('epic', 'feature', 'story', 'bug', 'hotfix', 'task', 'spike', 'subtask');

CREATE TYPE public."WorkCategory" AS ENUM ('development', 'backend', 'frontend', 'mobile', 'fullstack', 'devops', 'infra', 'platform', 'sre', 'database', 'security', 'data', 'analytics', 'ai_ml', 'qa', 'automation', 'design', 'research', 'product', 'project', 'agile', 'support', 'operations', 'documentation', 'training', 'architecture', 'planning');

CREATE TYPE public."TeamStatusCategory" AS ENUM ('proposed', 'in_progress', 'done', 'cancelled');

CREATE TYPE public."WorkResolution" AS ENUM ('fixed', 'wont_fix', 'duplicate', 'cannot_reproduce', 'invalid', 'works_as_designed');

CREATE TYPE public."WorkSeverity" AS ENUM ('blocker', 'major', 'minor', 'trivial');

CREATE TYPE public."WorkSize" AS ENUM ('P', 'M', 'G', 'GG', 'XG');

CREATE TYPE public."WorkComplexity" AS ENUM ('simple', 'medium', 'complex');

CREATE TYPE public."BoardType" AS ENUM ('kanban', 'scrum', 'calendar', 'timeline', 'table');

CREATE TYPE public."SprintStatus" AS ENUM ('planning', 'active', 'completed', 'cancelled');

CREATE TYPE public."WorkMethodology" AS ENUM ('sprint', 'kanban');

CREATE TYPE public."StatusPipeline" AS ENUM ('product', 'engineering', 'shared');

ALTER TABLE public."documentation_items" ADD COLUMN     "related_work_items" TEXT NOT NULL DEFAULT '[]';

CREATE TABLE public."user_board_favorites" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "board_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_board_favorites_pkey" PRIMARY KEY ("id")
);

CREATE TABLE public."team_statuses" (
    "id" TEXT NOT NULL,
    "team_id" TEXT NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "key" VARCHAR(50) NOT NULL,
    "category" public."TeamStatusCategory" NOT NULL,
    "color" VARCHAR(20),
    "position" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "team_statuses_pkey" PRIMARY KEY ("id")
);

CREATE TABLE public."workflow_statuses" (
    "id" TEXT NOT NULL,
    "key" VARCHAR(50) NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "category" public."TeamStatusCategory" NOT NULL,
    "pipeline" public."StatusPipeline" NOT NULL,
    "position" INTEGER NOT NULL,
    "color" VARCHAR(20),
    "description" TEXT,
    "is_system" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "workflow_statuses_pkey" PRIMARY KEY ("id")
);

CREATE TABLE public."workflow_presets" (
    "id" TEXT NOT NULL,
    "key" VARCHAR(50) NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "description" TEXT,
    "is_system" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "workflow_presets_pkey" PRIMARY KEY ("id")
);

CREATE TABLE public."workflow_preset_statuses" (
    "id" TEXT NOT NULL,
    "preset_id" TEXT NOT NULL,
    "status_id" TEXT NOT NULL,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workflow_preset_statuses_pkey" PRIMARY KEY ("id")
);

CREATE TABLE public."team_workflow_configs" (
    "id" TEXT NOT NULL,
    "team_id" TEXT NOT NULL,
    "preset_key" TEXT NOT NULL,
    "methodology" public."WorkMethodology" NOT NULL DEFAULT 'kanban',
    "sprint_duration" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "team_workflow_configs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE public."work_items" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "team_id" TEXT NOT NULL,
    "key" VARCHAR(20) NOT NULL,
    "parent_id" TEXT,
    "path" TEXT NOT NULL,
    "level" INTEGER NOT NULL DEFAULT 0,
    "position" TEXT NOT NULL DEFAULT '0|hzzzzz:',
    "title" VARCHAR(300) NOT NULL,
    "description" TEXT,
    "emoji" VARCHAR(10),
    "item_type" public."WorkItemType" NOT NULL,
    "work_category" public."WorkCategory",
    "status_id" TEXT,
    "resolution" public."WorkResolution",
    "priority" public."WorkPriority" NOT NULL DEFAULT 'medium',
    "severity" public."WorkSeverity",
    "size" public."WorkSize",
    "story_points" INTEGER,
    "complexity" public."WorkComplexity",
    "estimated_hours" DECIMAL(6,2),
    "actual_hours" DECIMAL(6,2),
    "remaining_hours" DECIMAL(6,2),
    "reporter_id" TEXT NOT NULL,
    "assignee_id" TEXT,
    "qa_assignee_id" TEXT,
    "reviewer_id" TEXT,
    "sprint_id" TEXT,
    "epic_id" TEXT,
    "milestone_id" TEXT,
    "start_date" TIMESTAMP(3),
    "due_date" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "labels" TEXT NOT NULL DEFAULT '[]',
    "tags" TEXT[],
    "environment" VARCHAR(50),
    "blocked_by" TEXT NOT NULL DEFAULT '[]',
    "blocks" TEXT NOT NULL DEFAULT '[]',
    "related_items" TEXT NOT NULL DEFAULT '[]',
    "repository_url" TEXT,
    "branch_name" VARCHAR(100),
    "commit_hash" VARCHAR(50),
    "pull_request_url" TEXT,
    "affected_version" VARCHAR(50),
    "fix_version" VARCHAR(50),
    "component" VARCHAR(100),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" TEXT,
    "description_embedding" vector(768),
    "embedding_model" VARCHAR(50) DEFAULT 'text-embedding-004',
    "embedded_at" TIMESTAMP(3),

    CONSTRAINT "work_items_pkey" PRIMARY KEY ("id")
);

CREATE TABLE public."work_boards" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "team_id" TEXT NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "description" TEXT,
    "emoji" VARCHAR(10),
    "board_type" public."BoardType" NOT NULL DEFAULT 'kanban',
    "item_types" public."WorkItemType"[],
    "position" INTEGER NOT NULL DEFAULT 0,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "is_archived" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_boards_pkey" PRIMARY KEY ("id")
);

CREATE TABLE public."board_columns" (
    "id" TEXT NOT NULL,
    "board_id" TEXT NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "display_name" VARCHAR(100),
    "description" TEXT,
    "color" VARCHAR(20),
    "position" INTEGER NOT NULL DEFAULT 0,
    "work_in_progress_limit" INTEGER,
    "is_done_column" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "board_columns_pkey" PRIMARY KEY ("id")
);

CREATE TABLE public."board_column_statuses" (
    "id" TEXT NOT NULL,
    "column_id" TEXT NOT NULL,
    "status_id" TEXT NOT NULL,
    "display_name" VARCHAR(100),
    "position" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "board_column_statuses_pkey" PRIMARY KEY ("id")
);

CREATE TABLE public."sprints" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "team_id" TEXT NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "goal" TEXT,
    "description" TEXT,
    "start_date" TIMESTAMP(3) NOT NULL,
    "end_date" TIMESTAMP(3) NOT NULL,
    "capacity_hours" DECIMAL(6,2),
    "planned_points" INTEGER,
    "completed_points" INTEGER DEFAULT 0,
    "velocity" DECIMAL(5,2),
    "status" public."SprintStatus" NOT NULL DEFAULT 'planning',
    "is_active" BOOLEAN NOT NULL DEFAULT false,
    "is_current" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "board_id" TEXT,

    CONSTRAINT "sprints_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "user_board_favorites_user_id_board_id_key" ON public."user_board_favorites"("user_id", "board_id");

CREATE INDEX "team_statuses_team_id_idx" ON public."team_statuses"("team_id");

CREATE UNIQUE INDEX "team_statuses_team_id_key_key" ON public."team_statuses"("team_id", "key");

CREATE UNIQUE INDEX "team_statuses_team_id_position_key" ON public."team_statuses"("team_id", "position");

CREATE UNIQUE INDEX "workflow_statuses_key_key" ON public."workflow_statuses"("key");

CREATE UNIQUE INDEX "workflow_statuses_position_key" ON public."workflow_statuses"("position");

CREATE UNIQUE INDEX "workflow_presets_key_key" ON public."workflow_presets"("key");

CREATE UNIQUE INDEX "workflow_preset_statuses_preset_id_status_id_key" ON public."workflow_preset_statuses"("preset_id", "status_id");

CREATE UNIQUE INDEX "team_workflow_configs_team_id_key" ON public."team_workflow_configs"("team_id");

CREATE INDEX "work_items_tenant_id_idx" ON public."work_items"("tenant_id");

CREATE INDEX "work_items_team_id_idx" ON public."work_items"("team_id");

CREATE INDEX "work_items_key_idx" ON public."work_items"("key");

CREATE INDEX "work_items_parent_id_idx" ON public."work_items"("parent_id");

CREATE INDEX "work_items_assignee_id_idx" ON public."work_items"("assignee_id");

CREATE INDEX "work_items_sprint_id_idx" ON public."work_items"("sprint_id");

CREATE INDEX "work_items_epic_id_idx" ON public."work_items"("epic_id");

CREATE INDEX "work_items_status_id_idx" ON public."work_items"("status_id");

CREATE INDEX "work_items_priority_idx" ON public."work_items"("priority");

CREATE INDEX "work_items_tenant_id_team_id_position_idx" ON public."work_items"("tenant_id", "team_id", "position");

CREATE INDEX "work_items_tenant_id_team_id_level_position_idx" ON public."work_items"("tenant_id", "team_id", "level", "position");

CREATE INDEX "work_items_item_type_idx" ON public."work_items"("item_type");

CREATE INDEX "work_items_reporter_id_idx" ON public."work_items"("reporter_id");

CREATE INDEX "work_items_qa_assignee_id_idx" ON public."work_items"("qa_assignee_id");

CREATE INDEX "work_items_reviewer_id_idx" ON public."work_items"("reviewer_id");

CREATE INDEX "work_items_updated_by_idx" ON public."work_items"("updated_by");

CREATE INDEX "work_items_tenant_id_team_id_status_id_idx" ON public."work_items"("tenant_id", "team_id", "status_id");

CREATE INDEX "work_items_tenant_id_team_id_item_type_idx" ON public."work_items"("tenant_id", "team_id", "item_type");

CREATE INDEX "work_items_tenant_id_team_id_priority_idx" ON public."work_items"("tenant_id", "team_id", "priority");

CREATE UNIQUE INDEX "work_items_key_tenant_id_key" ON public."work_items"("key", "tenant_id");

CREATE UNIQUE INDEX "work_items_path_tenant_id_key" ON public."work_items"("path", "tenant_id");

CREATE INDEX "work_boards_team_id_idx" ON public."work_boards"("team_id");

CREATE UNIQUE INDEX "work_boards_tenant_id_team_id_position_key" ON public."work_boards"("tenant_id", "team_id", "position");

CREATE UNIQUE INDEX "board_columns_board_id_position_key" ON public."board_columns"("board_id", "position");

CREATE UNIQUE INDEX "board_column_statuses_column_id_status_id_key" ON public."board_column_statuses"("column_id", "status_id");

CREATE INDEX "sprints_team_id_is_active_idx" ON public."sprints"("team_id", "is_active");

CREATE INDEX "sprints_team_id_is_current_idx" ON public."sprints"("team_id", "is_current");

CREATE INDEX "sprints_board_id_idx" ON public."sprints"("board_id");

CREATE INDEX "sprints_tenant_id_team_id_is_active_idx" ON public."sprints"("tenant_id", "team_id", "is_active");

CREATE UNIQUE INDEX "sprints_tenant_id_team_id_name_key" ON public."sprints"("tenant_id", "team_id", "name");

ALTER TABLE public."user_board_favorites" ADD CONSTRAINT "user_board_favorites_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES public."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE public."user_board_favorites" ADD CONSTRAINT "user_board_favorites_board_id_fkey" FOREIGN KEY ("board_id") REFERENCES public."work_boards"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE public."team_statuses" ADD CONSTRAINT "team_statuses_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES public."teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE public."workflow_preset_statuses" ADD CONSTRAINT "workflow_preset_statuses_preset_id_fkey" FOREIGN KEY ("preset_id") REFERENCES public."workflow_presets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE public."workflow_preset_statuses" ADD CONSTRAINT "workflow_preset_statuses_status_id_fkey" FOREIGN KEY ("status_id") REFERENCES public."workflow_statuses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE public."team_workflow_configs" ADD CONSTRAINT "team_workflow_configs_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES public."teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE public."team_workflow_configs" ADD CONSTRAINT "team_workflow_configs_preset_key_fkey" FOREIGN KEY ("preset_key") REFERENCES public."workflow_presets"("key") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."work_items" ADD CONSTRAINT "work_items_assignee_id_fkey" FOREIGN KEY ("assignee_id") REFERENCES public."users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public."work_items" ADD CONSTRAINT "work_items_epic_id_fkey" FOREIGN KEY ("epic_id") REFERENCES public."work_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public."work_items" ADD CONSTRAINT "work_items_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES public."work_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public."work_items" ADD CONSTRAINT "work_items_qa_assignee_id_fkey" FOREIGN KEY ("qa_assignee_id") REFERENCES public."users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public."work_items" ADD CONSTRAINT "work_items_reporter_id_fkey" FOREIGN KEY ("reporter_id") REFERENCES public."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."work_items" ADD CONSTRAINT "work_items_reviewer_id_fkey" FOREIGN KEY ("reviewer_id") REFERENCES public."users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public."work_items" ADD CONSTRAINT "work_items_sprint_id_fkey" FOREIGN KEY ("sprint_id") REFERENCES public."sprints"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public."work_items" ADD CONSTRAINT "work_items_status_id_fkey" FOREIGN KEY ("status_id") REFERENCES public."workflow_statuses"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public."work_items" ADD CONSTRAINT "work_items_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES public."teams"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."work_items" ADD CONSTRAINT "work_items_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES public."tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."work_items" ADD CONSTRAINT "work_items_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES public."users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public."work_boards" ADD CONSTRAINT "work_boards_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES public."teams"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."work_boards" ADD CONSTRAINT "work_boards_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES public."tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."board_columns" ADD CONSTRAINT "board_columns_board_id_fkey" FOREIGN KEY ("board_id") REFERENCES public."work_boards"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE public."board_column_statuses" ADD CONSTRAINT "board_column_statuses_column_id_fkey" FOREIGN KEY ("column_id") REFERENCES public."board_columns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE public."board_column_statuses" ADD CONSTRAINT "board_column_statuses_status_id_fkey" FOREIGN KEY ("status_id") REFERENCES public."workflow_statuses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."sprints" ADD CONSTRAINT "sprints_board_id_fkey" FOREIGN KEY ("board_id") REFERENCES public."work_boards"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public."sprints" ADD CONSTRAINT "sprints_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES public."teams"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."sprints" ADD CONSTRAINT "sprints_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES public."tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Same posture as before the drop: RLS on, no policies (the API connects as the table owner).
ALTER TABLE public."user_board_favorites" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."team_statuses" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."workflow_statuses" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."workflow_presets" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."workflow_preset_statuses" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."team_workflow_configs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."work_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."work_boards" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."board_columns" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."board_column_statuses" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."sprints" ENABLE ROW LEVEL SECURITY;
