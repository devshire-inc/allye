-- 202610012259_projects_module: phase pre (own transaction, before the deploy).
-- Generated with `prisma migrate diff --from-schema-datamodel <develop schema> --to-schema-datamodel
-- prisma/schema.prisma --script`, enum ADD VALUE statements moved to 00_enums.sql, then hardened:
-- schema-qualified names, a drift guard that refuses to run if any object of this module already
-- exists (so IF NOT EXISTS below never hides a divergent object), RLS enabled with no policies.
-- Additive only: 6 new enums, 12 new tables, 2 nullable columns + 1 index + 1 FK on comments.
-- Nothing here uses the labels added by 00_enums.sql.

DO $$
DECLARE
  found text;
BEGIN
  IF to_regclass('public.tenants') IS NULL OR to_regclass('public.teams') IS NULL
     OR to_regclass('public.users') IS NULL OR to_regclass('public.comments') IS NULL
     OR to_regtype('public."WorkPriority"') IS NULL THEN
    RAISE EXCEPTION 'projects_module precondition failed: tenants/teams/users/comments or WorkPriority is missing';
  END IF;

  SELECT string_agg(t, ', ') INTO found
    FROM unnest(ARRAY['projects','project_apps','epics','specs','spec_versions','spec_approvals','spec_reviewers','spec_anchors','spec_dependencies','spec_apps','tasks','task_dependencies']) AS t
   WHERE to_regclass('public.' || quote_ident(t)) IS NOT NULL;
  IF found IS NOT NULL THEN
    RAISE EXCEPTION 'projects_module drift guard: tables already exist: %', found;
  END IF;

  SELECT string_agg(t, ', ') INTO found
    FROM unnest(ARRAY['SpecType','SpecStatus','TaskStatus','EpicStatus','ProjectStatus','SpecAnchorKind']) AS t
   WHERE to_regtype('public.' || quote_ident(t)) IS NOT NULL;
  IF found IS NOT NULL THEN
    RAISE EXCEPTION 'projects_module drift guard: enum types already exist: %', found;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'comments'
       AND column_name IN ('resolved_at', 'resolved_by')
  ) THEN
    RAISE EXCEPTION 'projects_module drift guard: comments.resolved_at/resolved_by already exist';
  END IF;
END
$$;

-- CreateEnum
CREATE TYPE public."SpecType" AS ENUM ('functional', 'technical', 'bugfix');

-- CreateEnum
CREATE TYPE public."SpecStatus" AS ENUM ('draft', 'in_review', 'approved', 'in_progress', 'done', 'cancelled');

-- CreateEnum
CREATE TYPE public."TaskStatus" AS ENUM ('todo', 'in_progress', 'in_review', 'done', 'cancelled');

-- CreateEnum
CREATE TYPE public."EpicStatus" AS ENUM ('planned', 'in_progress', 'done', 'cancelled');

-- CreateEnum
CREATE TYPE public."ProjectStatus" AS ENUM ('active', 'archived');

-- CreateEnum
CREATE TYPE public."SpecAnchorKind" AS ENUM ('BR', 'AC', 'D', 'NFR', 'Q');

-- AlterTable
ALTER TABLE public."comments" ADD COLUMN IF NOT EXISTS "resolved_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "resolved_by" TEXT;

-- CreateTable
CREATE TABLE IF NOT EXISTS public."projects" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "team_id" TEXT NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "key" VARCHAR(10) NOT NULL,
    "description" TEXT,
    "status" public."ProjectStatus" NOT NULL DEFAULT 'active',
    "next_key_number" INTEGER NOT NULL DEFAULT 1,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS public."project_apps" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "repository_url" TEXT,
    "default_branch" VARCHAR(120),
    "description" TEXT,
    "archived_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "project_apps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS public."epics" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "key" VARCHAR(20) NOT NULL,
    "title" VARCHAR(300) NOT NULL,
    "description" TEXT,
    "status" public."EpicStatus" NOT NULL DEFAULT 'planned',
    "position" INTEGER NOT NULL DEFAULT 0,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "cancelled_at" TIMESTAMP(3),

    CONSTRAINT "epics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS public."specs" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "epic_id" TEXT,
    "key" VARCHAR(20) NOT NULL,
    "title" VARCHAR(300) NOT NULL,
    "type" public."SpecType" NOT NULL DEFAULT 'functional',
    "status" public."SpecStatus" NOT NULL DEFAULT 'draft',
    "priority" public."WorkPriority" NOT NULL DEFAULT 'medium',
    "owner_id" TEXT NOT NULL,
    "content" TEXT NOT NULL DEFAULT '',
    "current_version" INTEGER NOT NULL DEFAULT 1,
    "next_task_number" INTEGER NOT NULL DEFAULT 1,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "submitted_at" TIMESTAMP(3),
    "approved_at" TIMESTAMP(3),
    "started_at" TIMESTAMP(3),
    "done_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "specs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS public."spec_versions" (
    "id" TEXT NOT NULL,
    "spec_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "title" VARCHAR(300) NOT NULL,
    "content" TEXT NOT NULL,
    "change_note" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spec_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS public."spec_approvals" (
    "id" TEXT NOT NULL,
    "spec_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "user_id" TEXT NOT NULL,
    "comment" TEXT,
    "source" VARCHAR(10) NOT NULL DEFAULT 'web',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spec_approvals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS public."spec_reviewers" (
    "spec_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "added_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spec_reviewers_pkey" PRIMARY KEY ("spec_id","user_id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS public."spec_anchors" (
    "id" TEXT NOT NULL,
    "spec_id" TEXT NOT NULL,
    "anchor" VARCHAR(20) NOT NULL,
    "kind" public."SpecAnchorKind" NOT NULL,
    "text" TEXT NOT NULL,
    "deprecated" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL,

    CONSTRAINT "spec_anchors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS public."spec_dependencies" (
    "spec_id" TEXT NOT NULL,
    "depends_on_spec_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spec_dependencies_pkey" PRIMARY KEY ("spec_id","depends_on_spec_id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS public."spec_apps" (
    "spec_id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,

    CONSTRAINT "spec_apps_pkey" PRIMARY KEY ("spec_id","app_id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS public."tasks" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "spec_id" TEXT NOT NULL,
    "key" VARCHAR(24) NOT NULL,
    "title" VARCHAR(300) NOT NULL,
    "status" public."TaskStatus" NOT NULL DEFAULT 'todo',
    "priority" public."WorkPriority" NOT NULL DEFAULT 'medium',
    "assignee_id" TEXT,
    "refs" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "files" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "verify" TEXT,
    "notes" VARCHAR(2000),
    "position" INTEGER NOT NULL DEFAULT 0,
    "branch_name" TEXT,
    "pr_url" TEXT,
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS public."task_dependencies" (
    "task_id" TEXT NOT NULL,
    "depends_on_task_id" TEXT NOT NULL,

    CONSTRAINT "task_dependencies_pkey" PRIMARY KEY ("task_id","depends_on_task_id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "projects_tenant_id_team_id_idx" ON public."projects"("tenant_id", "team_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "projects_tenant_id_key_key" ON public."projects"("tenant_id", "key");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "projects_tenant_id_team_id_name_key" ON public."projects"("tenant_id", "team_id", "name");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "project_apps_project_id_archived_at_idx" ON public."project_apps"("project_id", "archived_at");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "project_apps_project_id_name_key" ON public."project_apps"("project_id", "name");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "epics_project_id_status_idx" ON public."epics"("project_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "epics_tenant_id_key_key" ON public."epics"("tenant_id", "key");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "specs_project_id_status_idx" ON public."specs"("project_id", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "specs_epic_id_idx" ON public."specs"("epic_id");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "specs_tenant_id_owner_id_idx" ON public."specs"("tenant_id", "owner_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "specs_tenant_id_key_key" ON public."specs"("tenant_id", "key");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "spec_versions_spec_id_version_key" ON public."spec_versions"("spec_id", "version");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "spec_approvals_spec_id_version_idx" ON public."spec_approvals"("spec_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "spec_approvals_spec_id_version_user_id_key" ON public."spec_approvals"("spec_id", "version", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "spec_anchors_spec_id_anchor_key" ON public."spec_anchors"("spec_id", "anchor");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "tasks_project_id_status_idx" ON public."tasks"("project_id", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "tasks_spec_id_position_idx" ON public."tasks"("spec_id", "position");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "tasks_spec_id_title_idx" ON public."tasks"("spec_id", "title");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "tasks_assignee_id_status_idx" ON public."tasks"("assignee_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "tasks_tenant_id_key_key" ON public."tasks"("tenant_id", "key");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "comments_entity_type_entity_id_resolved_at_idx" ON public."comments"("entity_type", "entity_id", "resolved_at");

-- AddForeignKey
ALTER TABLE public."comments" ADD CONSTRAINT "comments_resolved_by_fkey" FOREIGN KEY ("resolved_by") REFERENCES public."users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."projects" ADD CONSTRAINT "projects_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES public."tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."projects" ADD CONSTRAINT "projects_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES public."teams"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."project_apps" ADD CONSTRAINT "project_apps_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES public."projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."epics" ADD CONSTRAINT "epics_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES public."projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."specs" ADD CONSTRAINT "specs_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES public."projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."specs" ADD CONSTRAINT "specs_epic_id_fkey" FOREIGN KEY ("epic_id") REFERENCES public."epics"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."specs" ADD CONSTRAINT "specs_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES public."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."spec_versions" ADD CONSTRAINT "spec_versions_spec_id_fkey" FOREIGN KEY ("spec_id") REFERENCES public."specs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."spec_approvals" ADD CONSTRAINT "spec_approvals_spec_id_fkey" FOREIGN KEY ("spec_id") REFERENCES public."specs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."spec_approvals" ADD CONSTRAINT "spec_approvals_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES public."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."spec_reviewers" ADD CONSTRAINT "spec_reviewers_spec_id_fkey" FOREIGN KEY ("spec_id") REFERENCES public."specs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."spec_reviewers" ADD CONSTRAINT "spec_reviewers_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES public."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."spec_anchors" ADD CONSTRAINT "spec_anchors_spec_id_fkey" FOREIGN KEY ("spec_id") REFERENCES public."specs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."spec_dependencies" ADD CONSTRAINT "spec_dependencies_spec_id_fkey" FOREIGN KEY ("spec_id") REFERENCES public."specs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."spec_dependencies" ADD CONSTRAINT "spec_dependencies_depends_on_spec_id_fkey" FOREIGN KEY ("depends_on_spec_id") REFERENCES public."specs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."spec_apps" ADD CONSTRAINT "spec_apps_spec_id_fkey" FOREIGN KEY ("spec_id") REFERENCES public."specs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."spec_apps" ADD CONSTRAINT "spec_apps_app_id_fkey" FOREIGN KEY ("app_id") REFERENCES public."project_apps"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."tasks" ADD CONSTRAINT "tasks_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES public."projects"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."tasks" ADD CONSTRAINT "tasks_spec_id_fkey" FOREIGN KEY ("spec_id") REFERENCES public."specs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."tasks" ADD CONSTRAINT "tasks_assignee_id_fkey" FOREIGN KEY ("assignee_id") REFERENCES public."users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."task_dependencies" ADD CONSTRAINT "task_dependencies_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES public."tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE public."task_dependencies" ADD CONSTRAINT "task_dependencies_depends_on_task_id_fkey" FOREIGN KEY ("depends_on_task_id") REFERENCES public."tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row Level Security: enabled with no policies, matching the existing public tables. PostgREST
-- (anon/authenticated) sees no rows; the API connects as postgres (owner, BYPASSRLS).
ALTER TABLE public."projects" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."project_apps" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."epics" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."specs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."spec_versions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."spec_approvals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."spec_reviewers" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."spec_anchors" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."spec_dependencies" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."spec_apps" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."tasks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."task_dependencies" ENABLE ROW LEVEL SECURITY;
