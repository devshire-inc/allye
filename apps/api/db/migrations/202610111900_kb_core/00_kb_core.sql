-- 202610111900_kb_core / 00_kb_core.sql: phase pre (own transaction).
-- allye:lock-timeout=5s
-- ALY-42.1 (AC-39, AC-47, D-10): every kb_* table of the knowledge base epic in one migration.
-- Hand written; mirrors the kb models appended to prisma/schema.prisma (the drift gate compares them).
-- Everything here is new (no existing table is touched), so it is additive and backward compatible.
-- What Prisma cannot express lives only here and is ignored by the drift gate: partial unique indexes,
-- CHECK constraints, the generated tsv column, triggers and RLS. The HNSW index is in the post file.
-- Foreign keys to tenants, projects, users and specs are intentionally absent (those models get no
-- back-relations); kb_* tables reference each other only, always together with tenant_id so a child
-- can never point at a page or space of another tenant.

DO $$
DECLARE
  existing text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
    RAISE EXCEPTION 'kb_core precondition failed: the pgvector extension "vector" is not installed';
  END IF;
  SELECT string_agg(c.relname, ', ') INTO existing
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname LIKE 'kb\_%' AND c.relkind IN ('r', 'v', 'm', 'f', 'p');
  IF existing IS NOT NULL THEN
    RAISE EXCEPTION 'kb_core drift guard: kb_* relations already exist: %', existing;
  END IF;
  SELECT string_agg(t.typname, ', ') INTO existing
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
   WHERE n.nspname = 'public' AND t.typname LIKE 'Kb%' AND t.typtype = 'e';
  IF existing IS NOT NULL THEN
    RAISE EXCEPTION 'kb_core drift guard: Kb* enum types already exist: %', existing;
  END IF;
END
$$;

-- CreateEnum
CREATE TYPE public."KbSpaceKind" AS ENUM ('company', 'project', 'personal');
CREATE TYPE public."KbSource" AS ENUM ('human', 'agent', 'migration');
CREATE TYPE public."KbAttachmentStatus" AS ENUM ('pending', 'ready');
CREATE TYPE public."KbMigrationStatus" AS ENUM ('pending', 'approved', 'skipped', 'migrated', 'failed');
CREATE TYPE public."KbMigrationConfidence" AS ENUM ('high', 'medium', 'none');

-- CreateTable: spaces (one company per tenant, one per project, one personal per member). Names are derived on read.
CREATE TABLE public."kb_spaces" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "kind" public."KbSpaceKind" NOT NULL,
    "project_id" TEXT,
    "owner_user_id" TEXT,
    "inbox_page_id" TEXT,
    "orphaned_at" TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kb_spaces_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "kb_spaces_inbox_personal_check" CHECK ("inbox_page_id" IS NULL OR "kind" = 'personal'),
    CONSTRAINT "kb_spaces_kind_shape_check" CHECK (
      ("kind" = 'company' AND "project_id" IS NULL AND "owner_user_id" IS NULL)
      OR ("kind" = 'project' AND "project_id" IS NOT NULL AND "owner_user_id" IS NULL)
      OR ("kind" = 'personal' AND "project_id" IS NULL AND "owner_user_id" IS NOT NULL)
    )
);

-- CreateTable: pages (adjacency list; a folder is a page with children).
CREATE TABLE public."kb_pages" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "space_id" TEXT NOT NULL,
    "parent_id" TEXT,
    "position" VARCHAR(64) COLLATE "C" NOT NULL,
    "short_id" VARCHAR(10) NOT NULL,
    "title" TEXT NOT NULL DEFAULT '',
    "content_md" TEXT NOT NULL DEFAULT '',
    "version" INTEGER NOT NULL DEFAULT 1,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "deleted_at" TIMESTAMP(3),
    "deleted_by" TEXT,
    "delete_batch_id" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" TEXT NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "index_dirty_at" TIMESTAMP(3),
    "index_attempts" INTEGER NOT NULL DEFAULT 0,
    "index_last_attempt_at" TIMESTAMP(3),

    CONSTRAINT "kb_pages_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "kb_pages_short_id_length_check" CHECK (char_length("short_id") = 10),
    CONSTRAINT "kb_pages_not_own_parent_check" CHECK ("parent_id" IS NULL OR "parent_id" <> "id")
);

-- CreateTable: versions; a row is also the editing session (open while closed_at IS NULL).
CREATE TABLE public."kb_page_versions" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "page_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "content_md" TEXT NOT NULL,
    "source" public."KbSource" NOT NULL,
    "actor_id" TEXT NOT NULL,
    "actor_client" TEXT,
    "mission_ref" VARCHAR(32),
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_save_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_at" TIMESTAMP(3),
    "restored_from" INTEGER,
    "redacted_at" TIMESTAMP(3),

    CONSTRAINT "kb_page_versions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "kb_page_versions_closed_after_start_check" CHECK ("closed_at" IS NULL OR "closed_at" >= "started_at"),
    CONSTRAINT "kb_page_versions_actor_client_length_check" CHECK ("actor_client" IS NULL OR char_length("actor_client") <= 100)
);

-- CreateTable: revision log (sha256 of the last 50 revisions per page, used to verify base content).
CREATE TABLE public."kb_page_revisions" (
    "page_id" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "content_sha256" CHAR(64) NOT NULL,

    CONSTRAINT "kb_page_revisions_pkey" PRIMARY KEY ("page_id", "revision")
);

-- CreateTable: events (daily caps, copy provenance, trash, redaction). page_id has NO foreign key: events
-- outlive the purge of their page. A copied_from event is stored with page_id = the copy and
-- related_page_id = the source page.
CREATE TABLE public."kb_page_events" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "page_id" TEXT NOT NULL,
    "type" VARCHAR(30) NOT NULL,
    "actor_id" TEXT NOT NULL,
    "source" public."KbSource" NOT NULL,
    "from_parent_id" TEXT,
    "to_parent_id" TEXT,
    "related_page_id" TEXT,
    "version" INTEGER,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kb_page_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "kb_page_events_type_check" CHECK ("type" ~ '^[a-z][a-z_]{0,29}$')
);

-- CreateTable: links recomputed on each save of the source page (target is a page or a spec).
CREATE TABLE public."kb_links" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "source_page_id" TEXT NOT NULL,
    "target_page_id" TEXT,
    "target_spec_id" TEXT,

    CONSTRAINT "kb_links_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "kb_links_one_target_check" CHECK (("target_page_id" IS NULL) <> ("target_spec_id" IS NULL))
);

-- CreateTable: attachments (private bucket; staged, verified, then copied to a ready key).
CREATE TABLE public."kb_attachments" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "page_id" TEXT NOT NULL,
    "storage_key" TEXT,
    "staging_key" TEXT,
    "filename" TEXT NOT NULL,
    "mime_type" VARCHAR(100) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "sha256" CHAR(64),
    "width" INTEGER,
    "height" INTEGER,
    "status" public."KbAttachmentStatus" NOT NULL DEFAULT 'pending',
    "token_expires_at" TIMESTAMP(3),
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kb_attachments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "kb_attachments_size_check" CHECK ("size_bytes" > 0),
    CONSTRAINT "kb_attachments_dimensions_check" CHECK (("width" IS NULL OR "width" > 0) AND ("height" IS NULL OR "height" > 0)),
    CONSTRAINT "kb_attachments_ready_check" CHECK ("status" <> 'ready' OR ("storage_key" IS NOT NULL AND "sha256" IS NOT NULL))
);

-- CreateTable: per-tenant settings and daily embedding counters (owned by the vector search spec).
CREATE TABLE public."kb_tenant_settings" (
    "tenant_id" TEXT NOT NULL,
    "embeddings_enabled" BOOLEAN NOT NULL DEFAULT true,
    "embed_day" DATE,
    "embed_chunks_day" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "kb_tenant_settings_pkey" PRIMARY KEY ("tenant_id")
);

-- CreateTable: single global row (id = 1) with the persisted embedding model and the model-change candidate.
-- Not tenant scoped by design.
CREATE TABLE public."kb_embedding_state" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "model" VARCHAR(100) NOT NULL,
    "dimensions" INTEGER NOT NULL DEFAULT 768,
    "candidate_model" VARCHAR(100),
    "candidate_dimensions" INTEGER,
    "candidate_count" INTEGER NOT NULL DEFAULT 0,
    "changed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kb_embedding_state_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "kb_embedding_state_single_row_check" CHECK ("id" = 1)
);

-- CreateTable: heading-aware chunks (full text now, vectors later; owned by the search specs).
CREATE TABLE public."kb_chunks" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "space_id" TEXT NOT NULL,
    "page_id" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "heading_path" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "breadcrumb" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "content_hash" CHAR(64) NOT NULL,
    "page_revision" INTEGER NOT NULL,
    "tsv" tsvector GENERATED ALWAYS AS (
      to_tsvector('simple', coalesce("breadcrumb", '') || ' ' || coalesce("text", ''))
    ) STORED,
    "embedding" vector(768),
    "embedding_model" VARCHAR(100),
    "embedding_dim" INTEGER,
    "embedded_at" TIMESTAMP(3),

    CONSTRAINT "kb_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateTable: legacy documentation migration report (owned by the legacy migration spec).
CREATE TABLE public."kb_migration_items" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "old_document_id" TEXT NOT NULL,
    "proposed_space_id" TEXT,
    "confidence" public."KbMigrationConfidence" NOT NULL DEFAULT 'none',
    "signals" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "status" public."KbMigrationStatus" NOT NULL DEFAULT 'pending',
    "reason" TEXT,
    "page_id" TEXT,
    "flags" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kb_migration_items_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "kb_migration_items_reason_length_check" CHECK ("reason" IS NULL OR char_length("reason") <= 500),
    CONSTRAINT "kb_migration_items_signals_check" CHECK (CASE WHEN jsonb_typeof("signals") = 'array' THEN jsonb_array_length("signals") <= 50 ELSE false END),
    CONSTRAINT "kb_migration_items_flags_check" CHECK (CASE WHEN jsonb_typeof("flags") = 'array' THEN jsonb_array_length("flags") <= 50 ELSE false END)
);

-- CreateTable: old folder to new page mapping (idempotent reuse across apply runs).
CREATE TABLE public."kb_migration_folders" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "old_folder_id" TEXT NOT NULL,
    "page_id" TEXT NOT NULL,

    CONSTRAINT "kb_migration_folders_pkey" PRIMARY KEY ("id")
);

-- CreateIndex (Prisma-visible)
CREATE UNIQUE INDEX "kb_spaces_id_tenant_id_key" ON public."kb_spaces"("id", "tenant_id");
CREATE INDEX "kb_spaces_tenant_id_kind_idx" ON public."kb_spaces"("tenant_id", "kind");

CREATE UNIQUE INDEX "kb_pages_short_id_key" ON public."kb_pages"("short_id");
CREATE UNIQUE INDEX "kb_pages_id_tenant_id_key" ON public."kb_pages"("id", "tenant_id");
CREATE UNIQUE INDEX "kb_pages_id_tenant_id_space_id_key" ON public."kb_pages"("id", "tenant_id", "space_id");
CREATE INDEX "kb_pages_parent_id_idx" ON public."kb_pages"("parent_id");
CREATE INDEX "kb_pages_tenant_id_space_id_deleted_at_idx" ON public."kb_pages"("tenant_id", "space_id", "deleted_at");
CREATE INDEX "kb_pages_delete_batch_id_idx" ON public."kb_pages"("delete_batch_id");

CREATE UNIQUE INDEX "kb_page_versions_page_id_version_key" ON public."kb_page_versions"("page_id", "version");
CREATE INDEX "kb_page_versions_tenant_id_actor_id_last_save_at_idx" ON public."kb_page_versions"("tenant_id", "actor_id", "last_save_at");

CREATE INDEX "kb_page_events_page_id_at_idx" ON public."kb_page_events"("page_id", "at");
CREATE INDEX "kb_page_events_tenant_id_actor_id_source_at_idx" ON public."kb_page_events"("tenant_id", "actor_id", "source", "at");
CREATE INDEX "kb_page_events_related_page_id_idx" ON public."kb_page_events"("related_page_id");

CREATE UNIQUE INDEX "kb_links_source_page_id_target_page_id_key" ON public."kb_links"("source_page_id", "target_page_id");
CREATE UNIQUE INDEX "kb_links_source_page_id_target_spec_id_key" ON public."kb_links"("source_page_id", "target_spec_id");
CREATE INDEX "kb_links_target_page_id_idx" ON public."kb_links"("target_page_id");
CREATE INDEX "kb_links_tenant_id_target_spec_id_idx" ON public."kb_links"("tenant_id", "target_spec_id");

CREATE UNIQUE INDEX "kb_attachments_storage_key_key" ON public."kb_attachments"("storage_key");
CREATE UNIQUE INDEX "kb_attachments_staging_key_key" ON public."kb_attachments"("staging_key");
CREATE INDEX "kb_attachments_page_id_status_idx" ON public."kb_attachments"("page_id", "status");
CREATE INDEX "kb_attachments_tenant_id_status_idx" ON public."kb_attachments"("tenant_id", "status");
CREATE INDEX "kb_attachments_status_token_expires_at_idx" ON public."kb_attachments"("status", "token_expires_at");

CREATE UNIQUE INDEX "kb_chunks_page_id_ordinal_key" ON public."kb_chunks"("page_id", "ordinal");
CREATE INDEX "kb_chunks_tenant_id_space_id_idx" ON public."kb_chunks"("tenant_id", "space_id");
CREATE INDEX "kb_chunks_tsv_idx" ON public."kb_chunks" USING GIN ("tsv");

CREATE UNIQUE INDEX "kb_migration_items_tenant_id_old_document_id_key" ON public."kb_migration_items"("tenant_id", "old_document_id");
CREATE INDEX "kb_migration_items_tenant_id_status_idx" ON public."kb_migration_items"("tenant_id", "status");
CREATE INDEX "kb_migration_items_page_id_idx" ON public."kb_migration_items"("page_id");

CREATE UNIQUE INDEX "kb_migration_folders_tenant_id_old_folder_id_key" ON public."kb_migration_folders"("tenant_id", "old_folder_id");
CREATE INDEX "kb_migration_folders_page_id_idx" ON public."kb_migration_folders"("page_id");

-- CreateIndex (partial; invisible to Prisma, enforced here only)
-- One company space per tenant, one space per project, one personal space per (tenant, owner).
CREATE UNIQUE INDEX "kb_spaces_one_company_per_tenant_idx" ON public."kb_spaces"("tenant_id") WHERE "kind" = 'company';
CREATE UNIQUE INDEX "kb_spaces_one_per_project_idx" ON public."kb_spaces"("project_id") WHERE "kind" = 'project';
CREATE UNIQUE INDEX "kb_spaces_one_personal_per_owner_idx" ON public."kb_spaces"("tenant_id", "owner_user_id") WHERE "kind" = 'personal';
-- One position per non-trashed sibling (root pages have no parent, so they get their own index).
-- Positions are fractional strings: order them with COLLATE "C".
CREATE UNIQUE INDEX "kb_pages_sibling_position_idx" ON public."kb_pages"("space_id", "parent_id", "position") WHERE "deleted_at" IS NULL AND "parent_id" IS NOT NULL;
CREATE UNIQUE INDEX "kb_pages_root_position_idx" ON public."kb_pages"("space_id", "position") WHERE "deleted_at" IS NULL AND "parent_id" IS NULL;
-- Reindex selection (rows marked dirty by the core).
CREATE INDEX "kb_pages_index_dirty_idx" ON public."kb_pages"("tenant_id", "index_dirty_at") WHERE "index_dirty_at" IS NOT NULL;
-- At most one open version row per page (D-12), and one open session per (page, actor, source).
CREATE UNIQUE INDEX "kb_page_versions_one_open_per_page_idx" ON public."kb_page_versions"("page_id") WHERE "closed_at" IS NULL;
CREATE UNIQUE INDEX "kb_page_versions_open_session_idx" ON public."kb_page_versions"("page_id", "actor_id", "source") WHERE "closed_at" IS NULL;

-- AddForeignKey (kb_* only, always with tenant_id; ON DELETE NO ACTION lets one statement delete a whole subtree)
-- Space FKs are ON UPDATE NO ACTION: a space id is never rewritten.
ALTER TABLE public."kb_pages" ADD CONSTRAINT "kb_pages_space_id_tenant_id_fkey" FOREIGN KEY ("space_id", "tenant_id") REFERENCES public."kb_spaces"("id", "tenant_id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE public."kb_pages" ADD CONSTRAINT "kb_pages_parent_id_tenant_id_space_id_fkey" FOREIGN KEY ("parent_id", "tenant_id", "space_id") REFERENCES public."kb_pages"("id", "tenant_id", "space_id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE public."kb_page_versions" ADD CONSTRAINT "kb_page_versions_page_id_tenant_id_fkey" FOREIGN KEY ("page_id", "tenant_id") REFERENCES public."kb_pages"("id", "tenant_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."kb_page_revisions" ADD CONSTRAINT "kb_page_revisions_page_id_tenant_id_fkey" FOREIGN KEY ("page_id", "tenant_id") REFERENCES public."kb_pages"("id", "tenant_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."kb_links" ADD CONSTRAINT "kb_links_source_page_id_tenant_id_fkey" FOREIGN KEY ("source_page_id", "tenant_id") REFERENCES public."kb_pages"("id", "tenant_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."kb_links" ADD CONSTRAINT "kb_links_target_page_id_tenant_id_fkey" FOREIGN KEY ("target_page_id", "tenant_id") REFERENCES public."kb_pages"("id", "tenant_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE public."kb_attachments" ADD CONSTRAINT "kb_attachments_page_id_tenant_id_fkey" FOREIGN KEY ("page_id", "tenant_id") REFERENCES public."kb_pages"("id", "tenant_id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE public."kb_chunks" ADD CONSTRAINT "kb_chunks_page_id_tenant_id_space_id_fkey" FOREIGN KEY ("page_id", "tenant_id", "space_id") REFERENCES public."kb_pages"("id", "tenant_id", "space_id") ON DELETE CASCADE ON UPDATE CASCADE;
-- Migration items: composite SET NULL would also null tenant_id (NOT NULL), so these two are NO ACTION and the
-- kb_pages BEFORE DELETE trigger below clears kb_migration_items.page_id before a page row disappears.
ALTER TABLE public."kb_migration_items" ADD CONSTRAINT "kb_migration_items_proposed_space_id_tenant_id_fkey" FOREIGN KEY ("proposed_space_id", "tenant_id") REFERENCES public."kb_spaces"("id", "tenant_id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE public."kb_migration_items" ADD CONSTRAINT "kb_migration_items_page_id_tenant_id_fkey" FOREIGN KEY ("page_id", "tenant_id") REFERENCES public."kb_pages"("id", "tenant_id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE public."kb_migration_folders" ADD CONSTRAINT "kb_migration_folders_page_id_tenant_id_fkey" FOREIGN KEY ("page_id", "tenant_id") REFERENCES public."kb_pages"("id", "tenant_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Triggers. PL/pgSQL bodies are not seen by Prisma.
-- A page keeps its short id for life (AC-47).
CREATE OR REPLACE FUNCTION public.kb_reject_short_id_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF NEW."short_id" IS DISTINCT FROM OLD."short_id" THEN
    RAISE EXCEPTION 'kb_pages.short_id is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER kb_pages_short_id_immutable BEFORE UPDATE OF "short_id" ON public."kb_pages"
  FOR EACH ROW EXECUTE FUNCTION public.kb_reject_short_id_update();

-- A page never changes space (AC-39); chunks and the sweeper rely on it.
CREATE OR REPLACE FUNCTION public.kb_reject_page_space_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF NEW."space_id" IS DISTINCT FROM OLD."space_id" THEN
    RAISE EXCEPTION 'kb_pages.space_id is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER kb_pages_space_immutable BEFORE UPDATE OF "space_id" ON public."kb_pages"
  FOR EACH ROW EXECUTE FUNCTION public.kb_reject_page_space_change();

-- Version rows (AC-39). An OPEN row may change only title, content_md, last_save_at, closed_at and
-- redacted_at (open to closed included); identity columns never change. A CLOSED row accepts only a
-- redaction: title and/or content change together with a strictly newer, non-future redacted_at, the
-- new text no longer than old * 2.5 + 64 code points (a placeholder of at most 12 code points replaces at
-- least 8 code points, so a legitimate redaction stays far below that), every other column unchanged.
-- Deletes are handled by kb_guard_version_delete (UPDATE-only trigger here).
CREATE OR REPLACE FUNCTION public.kb_reject_closed_version_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF OLD."closed_at" IS NULL THEN
    IF (to_jsonb(NEW) - ARRAY['title', 'content_md', 'last_save_at', 'closed_at', 'redacted_at'])
       IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['title', 'content_md', 'last_save_at', 'closed_at', 'redacted_at']) THEN
      RAISE EXCEPTION 'kb_page_versions: identity columns of a version row are immutable'
        USING ERRCODE = 'restrict_violation';
    END IF;
    -- An open row never carries a far-future redacted_at (the closed-row branch compares against it).
    IF NEW."redacted_at" IS NOT NULL
       AND NEW."redacted_at" > (clock_timestamp() AT TIME ZONE 'UTC') + interval '1 minute' THEN
      RAISE EXCEPTION 'kb_page_versions: redacted_at cannot be in the future'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."redacted_at" IS NOT NULL
     AND (OLD."redacted_at" IS NULL OR NEW."redacted_at" > OLD."redacted_at")
     AND NEW."redacted_at" <= (clock_timestamp() AT TIME ZONE 'UTC') + interval '1 minute'
     AND (NEW."title" IS DISTINCT FROM OLD."title" OR NEW."content_md" IS DISTINCT FROM OLD."content_md")
     AND char_length(NEW."content_md") <= char_length(OLD."content_md") * 2.5 + 64
     AND char_length(NEW."title") <= char_length(OLD."title") * 2.5 + 64
     AND (to_jsonb(NEW) - ARRAY['title', 'content_md', 'redacted_at'])
         = (to_jsonb(OLD) - ARRAY['title', 'content_md', 'redacted_at']) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'kb_page_versions: a closed version is frozen (only a bounded redaction with a newer redacted_at may change it)'
    USING ERRCODE = 'restrict_violation';
END
$fn$;

CREATE TRIGGER kb_page_versions_closed_frozen BEFORE UPDATE ON public."kb_page_versions"
  FOR EACH ROW EXECUTE FUNCTION public.kb_reject_closed_version_update();

-- A version row is deleted only by the cascade of a page purge (its page row is already gone) or by an
-- operator runbook that sets the transaction-local flag: SET LOCAL kb.purge = 'on'.
CREATE OR REPLACE FUNCTION public.kb_guard_version_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public."kb_pages" WHERE "id" = OLD."page_id")
     OR coalesce(current_setting('kb.purge', true), '') = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'kb_page_versions: versions are removed only by the purge of their page'
    USING ERRCODE = 'restrict_violation';
END
$fn$;

CREATE TRIGGER kb_page_versions_guard_delete BEFORE DELETE ON public."kb_page_versions"
  FOR EACH ROW EXECUTE FUNCTION public.kb_guard_version_delete();

-- Spaces never change tenant, kind, owner or project, and an orphaned space is un-orphaned only by the
-- audited support runbook: SET LOCAL kb.support_unorphan = 'on'.
CREATE OR REPLACE FUNCTION public.kb_guard_space_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."tenant_id" IS DISTINCT FROM OLD."tenant_id"
     OR NEW."kind" IS DISTINCT FROM OLD."kind"
     OR NEW."owner_user_id" IS DISTINCT FROM OLD."owner_user_id"
     OR NEW."project_id" IS DISTINCT FROM OLD."project_id" THEN
    RAISE EXCEPTION 'kb_spaces: id, tenant, kind, owner and project are immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD."orphaned_at" IS NOT NULL AND NEW."orphaned_at" IS NULL
     AND coalesce(current_setting('kb.support_unorphan', true), '') <> 'on' THEN
    RAISE EXCEPTION 'kb_spaces: an orphaned space is restored only by the audited support runbook' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER kb_spaces_guard_update BEFORE UPDATE ON public."kb_spaces"
  FOR EACH ROW EXECUTE FUNCTION public.kb_guard_space_update();

-- A space is deleted only by an operator/sweeper transaction that sets SET LOCAL kb.purge = 'on', so a
-- delete + reinsert cannot silently un-orphan a personal space.
CREATE OR REPLACE FUNCTION public.kb_guard_space_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF coalesce(current_setting('kb.purge', true), '') = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'kb_spaces: a space is deleted only by the purge runbook (kb.purge)'
    USING ERRCODE = 'restrict_violation';
END
$fn$;

CREATE TRIGGER kb_spaces_guard_delete BEFORE DELETE ON public."kb_spaces"
  FOR EACH ROW EXECUTE FUNCTION public.kb_guard_space_delete();

-- inbox_page_id must name a page of the same tenant and space. A composite FK cannot express this:
-- the referenced pair is (tenant_id, id-of-the-space), and ON DELETE SET NULL on a composite FK would
-- also null tenant_id/id of the referencing row (NOT NULL); the column-list form SET NULL (inbox_page_id)
-- is PG15+ and neither Prisma's schema nor its diff can model it (the drift gate would fail). A trigger
-- validates writes and kb_pages_release_refs clears the reference when the page is purged.
CREATE OR REPLACE FUNCTION public.kb_check_space_inbox()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF NEW."inbox_page_id" IS NOT NULL THEN
    -- FOR KEY SHARE: a concurrent purge of the inbox page waits for this transaction, so the
    -- reference cannot dangle after commit.
    PERFORM 1 FROM public."kb_pages" p
     WHERE p."id" = NEW."inbox_page_id" AND p."tenant_id" = NEW."tenant_id" AND p."space_id" = NEW."id"
       FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'kb_spaces.inbox_page_id must be a page of the same tenant and space'
        USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER kb_spaces_check_inbox BEFORE INSERT OR UPDATE OF "inbox_page_id" ON public."kb_spaces"
  FOR EACH ROW EXECUTE FUNCTION public.kb_check_space_inbox();

-- Page tree: no cycles (walk of at most 64 ancestors; the depth cap is 8). Concurrent opposite moves
-- are serialized by a per-space advisory lock taken here, besides the application's space-tree lock.
CREATE OR REPLACE FUNCTION public.kb_reject_page_cycle()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  cur text := NEW."parent_id";
  hops integer := 0;
BEGIN
  IF cur IS NULL OR (TG_OP = 'UPDATE' AND NEW."parent_id" IS NOT DISTINCT FROM OLD."parent_id") THEN
    RETURN NEW;
  END IF;
  -- Serialize tree changes of one space so concurrent opposite moves cannot both pass the walk.
  -- The application's space-tree lock remains the primary guard; this is the database backstop.
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW."space_id", 0));
  WHILE cur IS NOT NULL LOOP
    IF cur = NEW."id" THEN
      RAISE EXCEPTION 'kb_pages: a page cannot be its own ancestor' USING ERRCODE = 'restrict_violation';
    END IF;
    hops := hops + 1;
    IF hops > 64 THEN
      RAISE EXCEPTION 'kb_pages: ancestor chain too deep' USING ERRCODE = 'restrict_violation';
    END IF;
    SELECT p."parent_id" INTO cur FROM public."kb_pages" p WHERE p."id" = cur;
  END LOOP;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER kb_pages_no_cycle BEFORE INSERT OR UPDATE OF "parent_id" ON public."kb_pages"
  FOR EACH ROW EXECUTE FUNCTION public.kb_reject_page_cycle();

-- Before a page row is deleted, release the references that cannot be SET NULL by a composite FK.
CREATE OR REPLACE FUNCTION public.kb_pages_release_refs()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  UPDATE public."kb_migration_items" SET "page_id" = NULL WHERE "page_id" = OLD."id";
  UPDATE public."kb_spaces" SET "inbox_page_id" = NULL WHERE "id" = OLD."space_id" AND "inbox_page_id" = OLD."id";
  RETURN OLD;
END
$fn$;

CREATE TRIGGER kb_pages_release_refs BEFORE DELETE ON public."kb_pages"
  FOR EACH ROW EXECUTE FUNCTION public.kb_pages_release_refs();

-- TRUNCATE is refused on the tables that hold history or the tree. (The owner role can still
-- DISABLE TRIGGER; that bypass is accepted and belongs to operator runbooks.)
CREATE OR REPLACE FUNCTION public.kb_reject_truncate()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RAISE EXCEPTION 'kb: TRUNCATE is not allowed on %', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END
$fn$;

CREATE TRIGGER kb_page_versions_no_truncate BEFORE TRUNCATE ON public."kb_page_versions"
  FOR EACH STATEMENT EXECUTE FUNCTION public.kb_reject_truncate();
CREATE TRIGGER kb_pages_no_truncate BEFORE TRUNCATE ON public."kb_pages"
  FOR EACH STATEMENT EXECUTE FUNCTION public.kb_reject_truncate();
CREATE TRIGGER kb_page_events_no_truncate BEFORE TRUNCATE ON public."kb_page_events"
  FOR EACH STATEMENT EXECUTE FUNCTION public.kb_reject_truncate();
CREATE TRIGGER kb_spaces_no_truncate BEFORE TRUNCATE ON public."kb_spaces"
  FOR EACH STATEMENT EXECUTE FUNCTION public.kb_reject_truncate();

-- The single global embedding state row. The model is the one every existing embedding column of the
-- API already uses (768 dimensions); the vector search spec changes it only through its own flow.
INSERT INTO public."kb_embedding_state" ("id", "model", "dimensions") VALUES (1, 'gemini-embedding-001', 768);

-- Row Level Security: enabled with no policies, as on the other public tables. PostgREST
-- (anon/authenticated) sees no rows; the API connects as postgres (owner, BYPASSRLS).
ALTER TABLE public."kb_spaces" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."kb_pages" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."kb_page_versions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."kb_page_revisions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."kb_page_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."kb_links" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."kb_attachments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."kb_tenant_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."kb_embedding_state" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."kb_chunks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."kb_migration_items" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."kb_migration_folders" ENABLE ROW LEVEL SECURITY;

-- Grants: the Supabase default grants to anon/authenticated are removed explicitly (RLS without
-- policies already hides every row; this removes the privileges too). Guarded so databases without
-- these roles (local, CI) work.
DO $$
DECLARE
  r text;
  obj record;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOR obj IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname LIKE 'kb\_%' LOOP
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', obj.relname, r);
      END LOOP;
      FOR obj IN SELECT p.oid::regprocedure::text AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                  WHERE n.nspname = 'public' AND p.proname LIKE 'kb\_%' LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', obj.sig, r);
      END LOOP;
    END IF;
  END LOOP;
  FOR obj IN SELECT p.oid::regprocedure::text AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'public' AND p.proname LIKE 'kb\_%' LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', obj.sig);
  END LOOP;
END
$$;
