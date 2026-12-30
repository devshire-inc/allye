-- 202610111901_kb_backfill_spaces: phase post (after the new build answers /health).
-- ALY-42.2 (BR-01, AC-01, D-01, D-20): one company space per tenant and one project space per live
-- project, for tenants and projects that existed before the knowledge base. The new build ensures
-- both lazily too (listing, project creation); this file only closes the gap for existing rows.
--
-- Idempotent: every INSERT carries the predicate of the partial unique index it targets
-- (kb_spaces_one_company_per_tenant_idx, kb_spaces_one_per_project_idx), so a re-run, or a
-- concurrent ensure from the running build, inserts nothing twice.
-- Project spaces take tenant_id from projects.tenant_id (kb has no FK to projects and the unique
-- project_id index means a wrong-tenant row would squat a project's only space).
-- Soft-deleted projects and projects of a soft-deleted team are skipped (D-20: their space would be
-- unreadable and purged anyway).
-- Personal spaces are never created here: they are created on the first write that addresses ~me.
-- created_at/updated_at are supplied explicitly although both have a DB default.

INSERT INTO public."kb_spaces" ("id", "tenant_id", "kind", "created_at", "updated_at")
SELECT gen_random_uuid()::text,
       t."id",
       'company'::public."KbSpaceKind",
       now(),
       now()
  FROM public."tenants" t
ON CONFLICT ("tenant_id") WHERE "kind" = 'company' DO NOTHING;

INSERT INTO public."kb_spaces" ("id", "tenant_id", "kind", "project_id", "created_at", "updated_at")
SELECT gen_random_uuid()::text,
       p."tenant_id",
       'project'::public."KbSpaceKind",
       p."id",
       now(),
       now()
  FROM public."projects" p
  JOIN public."teams" t ON t."id" = p."team_id" AND t."tenant_id" = p."tenant_id" AND t."deleted_at" IS NULL
 WHERE p."deleted_at" IS NULL
ON CONFLICT ("project_id") WHERE "kind" = 'project' DO NOTHING;
