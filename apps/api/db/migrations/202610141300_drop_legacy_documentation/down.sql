-- 202610141300_drop_legacy_documentation: manual rollback only, never run by CI.
-- Recreates the EMPTY legacy structures (enums DocumentationType / DocumentationStatus, table
-- documentation_items with its indexes, both HNSW indexes and foreign keys) exactly as the last
-- Prisma schema before ALY-62.4 defined them (without related_work_items, dropped by
-- 202610031200_drop_legacy_work_items), so a build from before the removal can boot again.
-- It does NOT restore data: the rows stay in allye_ops.archived_documentation_items (enum values as
-- text, no vectors, credentials already redacted) and must be copied back by hand if ever needed.
-- The archive is kept. Requires the vector extension (embedding, embedding_v2).
-- Note: 202610031200_drop_legacy_work_items/down.sql re-adds documentation_items.related_work_items;
-- roll this folder back first if both are ever rolled back.

DO $$
BEGIN
  IF to_regclass('public.documentation_items') IS NOT NULL THEN
    RAISE EXCEPTION 'drop_legacy_documentation down refused: public.documentation_items already exists';
  END IF;
  IF to_regtype('public."DocumentationType"') IS NOT NULL OR to_regtype('public."DocumentationStatus"') IS NOT NULL THEN
    RAISE EXCEPTION 'drop_legacy_documentation down refused: DocumentationType or DocumentationStatus already exists';
  END IF;
END
$$;

CREATE TYPE public."DocumentationType" AS ENUM ('folder', 'project', 'page', 'api_doc', 'guide', 'tutorial', 'runbook', 'playbook', 'sop', 'kb_article', 'faq', 'glossary', 'template', 'standard', 'checklist');

CREATE TYPE public."DocumentationStatus" AS ENUM ('draft', 'review', 'published', 'archived');

CREATE TABLE public."documentation_items" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "team_id" TEXT,
    "parent_id" TEXT,
    "path" TEXT NOT NULL,
    "level" INTEGER NOT NULL DEFAULT 0,
    "position" TEXT NOT NULL DEFAULT 'a00',
    "title" VARCHAR(300) NOT NULL,
    "emoji" VARCHAR(10),
    "description" TEXT,
    "content" TEXT NOT NULL DEFAULT '',
    "doc_type" public."DocumentationType" NOT NULL DEFAULT 'page',
    "status" public."DocumentationStatus" NOT NULL DEFAULT 'draft',
    "language" VARCHAR(10) NOT NULL DEFAULT 'pt',
    "author_user_id" TEXT NOT NULL,
    "reviewer_user_id" TEXT,
    "owner_user_id" TEXT,
    "version" VARCHAR(20) NOT NULL DEFAULT '1.0',
    "is_latest" BOOLEAN NOT NULL DEFAULT true,
    "parent_version_id" TEXT,
    "published_at" TIMESTAMP(3),
    "last_reviewed_at" TIMESTAMP(3),
    "next_review_date" TIMESTAMP(3),
    "archived_at" TIMESTAMP(3),
    "tags" TEXT[],
    "category" VARCHAR(100),
    "keywords" TEXT[],
    "view_count" INTEGER NOT NULL DEFAULT 0,
    "like_count" INTEGER NOT NULL DEFAULT 0,
    "comment_count" INTEGER NOT NULL DEFAULT 0,
    "is_public" BOOLEAN NOT NULL DEFAULT false,
    "allow_comments" BOOLEAN NOT NULL DEFAULT true,
    "allow_suggestions" BOOLEAN NOT NULL DEFAULT true,
    "notification_enabled" BOOLEAN NOT NULL DEFAULT true,
    "external_links" TEXT NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" TEXT,
    "embedding" vector(768),
    "embedding_model" VARCHAR(50) DEFAULT 'gemini-embedding-001',
    "embedded_at" TIMESTAMP(3),
    "embedding_v2" vector(768),
    "embedding_model_v2" VARCHAR(50),
    "embedded_at_v2" TIMESTAMP(3),

    CONSTRAINT "documentation_items_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "documentation_items_tenant_id_idx" ON public."documentation_items"("tenant_id");

CREATE INDEX "documentation_items_team_id_idx" ON public."documentation_items"("team_id");

CREATE INDEX "documentation_items_parent_id_idx" ON public."documentation_items"("parent_id");

CREATE INDEX "documentation_items_author_user_id_idx" ON public."documentation_items"("author_user_id");

CREATE INDEX "documentation_items_status_idx" ON public."documentation_items"("status");

CREATE INDEX "documentation_items_tenant_id_team_id_idx" ON public."documentation_items"("tenant_id", "team_id");

CREATE INDEX "documentation_items_tenant_id_team_id_position_idx" ON public."documentation_items"("tenant_id", "team_id", "position");

CREATE UNIQUE INDEX "documentation_items_path_tenant_id_key" ON public."documentation_items"("path", "tenant_id");

ALTER TABLE public."documentation_items" ADD CONSTRAINT "documentation_items_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES public."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."documentation_items" ADD CONSTRAINT "documentation_items_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES public."users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public."documentation_items" ADD CONSTRAINT "documentation_items_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES public."documentation_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public."documentation_items" ADD CONSTRAINT "documentation_items_parent_version_id_fkey" FOREIGN KEY ("parent_version_id") REFERENCES public."documentation_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public."documentation_items" ADD CONSTRAINT "documentation_items_reviewer_user_id_fkey" FOREIGN KEY ("reviewer_user_id") REFERENCES public."users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public."documentation_items" ADD CONSTRAINT "documentation_items_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES public."teams"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public."documentation_items" ADD CONSTRAINT "documentation_items_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES public."tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public."documentation_items" ADD CONSTRAINT "documentation_items_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES public."users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- HNSW indexes (not expressible in the Prisma datamodel): v1 from prisma/migrate-hnsw-index.ts,
-- v2 from 202610111200_embedding_v2_expand/02_embedding_v2_indexes.sql.
CREATE INDEX idx_documentation_items_embedding_hnsw
  ON public."documentation_items" USING hnsw ("embedding" vector_cosine_ops) WITH (m = 16, ef_construction = 64);

CREATE INDEX idx_documentation_items_embedding_v2_hnsw
  ON public."documentation_items" USING hnsw ("embedding_v2" vector_cosine_ops);

-- Same posture as the other public tables: RLS on, no policies (the API connects as the table owner).
ALTER TABLE public."documentation_items" ENABLE ROW LEVEL SECURITY;
