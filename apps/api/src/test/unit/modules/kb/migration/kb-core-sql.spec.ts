import * as fs from "fs";
import * as path from "path";

// Structural proof of the kb_core migration (ALY-42.1). The real behavior of the triggers and
// indexes is proven on a database in CI; this spec pins what the SQL files declare.
const ROOT = path.resolve(__dirname, "../../../../../..");
const MIGRATIONS = path.join(ROOT, "db", "migrations");

const KB_TABLES = [
  "kb_spaces",
  "kb_pages",
  "kb_page_versions",
  "kb_page_revisions",
  "kb_page_events",
  "kb_links",
  "kb_attachments",
  "kb_tenant_settings",
  "kb_embedding_state",
  "kb_chunks",
  "kb_migration_items",
  "kb_migration_folders",
];

const folder = fs.readdirSync(MIGRATIONS).find((name) => /^\d{12}_kb_core$/.test(name));
const dir = path.join(MIGRATIONS, folder ?? "missing_kb_core");
const read = (name: string): string => fs.readFileSync(path.join(dir, name), "utf8");
const squash = (sql: string): string => sql.replace(/\s+/g, " ");

describe("kb_core migration files", () => {
  let pre: string;
  let post: string;
  let verify: string;
  let down: string;

  beforeAll(() => {
    pre = squash(read("00_kb_core.sql"));
    post = squash(read("10_kb_core.post.sql"));
    verify = squash(read("verify.sql"));
    down = squash(read("down.sql"));
  });

  it("is stamped after 202610111200_embedding_v2_expand, the last develop migration when it was re-stamped and has the required files", () => {
    expect(folder).toBeDefined();
    // Later folders (for example *_kb_backfill_spaces) legitimately sort after kb_core.
    expect((folder as string) > "202610111200_embedding_v2_expand").toBe(true);
    for (const file of ["00_kb_core.sql", "10_kb_core.post.sql", "README.md", "down.sql", "verify.sql"]) {
      expect(fs.existsSync(path.join(dir, file))).toBe(true);
    }
  });

  it("creates every kb table behind a drift guard", () => {
    for (const table of KB_TABLES) {
      expect(pre).toContain(`CREATE TABLE public."${table}"`);
    }
  });

  it("scopes every table but the single-row embedding state by tenant_id", () => {
    for (const table of KB_TABLES.filter((t) => t !== "kb_embedding_state")) {
      const match = new RegExp(`CREATE TABLE public\\."${table}" \\(([^;]*?)\\);`).exec(pre);
      expect(match?.[1]).toContain('"tenant_id" TEXT NOT NULL');
    }
  });

  it("enables row level security without policies on every kb table", () => {
    for (const table of KB_TABLES) {
      expect(pre).toContain(`ALTER TABLE public."${table}" ENABLE ROW LEVEL SECURITY`);
    }
    expect(pre).not.toMatch(/CREATE POLICY/i);
  });

  it("declares the partial unique indexes of AC-39 and the unique short id of AC-47", () => {
    expect(pre).toMatch(/CREATE UNIQUE INDEX[^;]*"kb_spaces_one_company_per_tenant_idx"[^;]*\("tenant_id"\) WHERE "kind" = 'company'/);
    expect(pre).toMatch(/CREATE UNIQUE INDEX[^;]*"kb_spaces_one_per_project_idx"[^;]*\("project_id"\) WHERE "kind" = 'project'/);
    expect(pre).toMatch(
      /CREATE UNIQUE INDEX[^;]*"kb_spaces_one_personal_per_owner_idx"[^;]*\("tenant_id", "owner_user_id"\) WHERE "kind" = 'personal'/,
    );
    expect(pre).toMatch(/CREATE UNIQUE INDEX[^;]*"kb_pages_sibling_position_idx"[^;]*WHERE "deleted_at" IS NULL AND "parent_id" IS NOT NULL/);
    expect(pre).toMatch(/CREATE UNIQUE INDEX[^;]*"kb_pages_root_position_idx"[^;]*WHERE "deleted_at" IS NULL AND "parent_id" IS NULL/);
    expect(pre).toMatch(/CREATE UNIQUE INDEX[^;]*"kb_page_versions_page_id_version_key"[^;]*\("page_id", "version"\)/);
    expect(pre).toMatch(/CREATE UNIQUE INDEX[^;]*"kb_page_versions_one_open_per_page_idx"[^;]*\("page_id"\) WHERE "closed_at" IS NULL/);
    expect(pre).toMatch(
      /CREATE UNIQUE INDEX[^;]*"kb_page_versions_open_session_idx"[^;]*\("page_id", "actor_id", "source"\) WHERE "closed_at" IS NULL/,
    );
    expect(pre).toMatch(/CREATE UNIQUE INDEX[^;]*"kb_pages_short_id_key"[^;]*\("short_id"\)(?! WHERE)/);
    expect(pre).toContain('"short_id" VARCHAR(10) NOT NULL');
  });

  it("declares the immutability triggers for short_id, page space and closed versions", () => {
    expect(pre).toMatch(/CREATE TRIGGER kb_pages_short_id_immutable BEFORE UPDATE OF "short_id" ON public\."kb_pages"/);
    expect(pre).toMatch(/CREATE TRIGGER kb_pages_space_immutable BEFORE UPDATE OF "space_id" ON public\."kb_pages"/);
    expect(pre).toMatch(/CREATE TRIGGER kb_page_versions_closed_frozen BEFORE UPDATE ON public\."kb_page_versions"/);
    // Purge deletes stay possible: the version trigger is not attached to DELETE.
    expect(pre).not.toMatch(/kb_page_versions_closed_frozen BEFORE (UPDATE OR DELETE|DELETE)/);
    // Closed rows only accept title/content with a new non-null redacted_at.
    expect(pre).toContain('NEW."redacted_at" IS NOT NULL');
    expect(pre).toContain('NEW."redacted_at" > OLD."redacted_at"');
    expect(pre).toContain("char_length(NEW.\"content_md\") <= char_length(OLD.\"content_md\") * 2.5 + 64");
    expect(pre).toContain("interval '1 minute'");
    expect(pre).toContain(`OLD."closed_at" IS NULL`);
  });

  it("ties chunks to their page by a composite cascade foreign key and indexes tsv with GIN", () => {
    expect(pre).toMatch(
      /"kb_chunks_page_id_tenant_id_space_id_fkey" FOREIGN KEY \("page_id", "tenant_id", "space_id"\) REFERENCES public\."kb_pages"\("id", "tenant_id", "space_id"\) ON DELETE CASCADE/,
    );
    expect(pre).toContain('"tsv" tsvector GENERATED ALWAYS AS');
    expect(pre).toMatch(/"kb_chunks_tsv_idx" ON public\."kb_chunks" USING GIN \("tsv"\)/);
    expect(pre).toContain('"embedding" vector(768)');
  });

  it("puts the HNSW index in the post file and no ADD VALUE anywhere", () => {
    expect(post).toMatch(/USING hnsw \("embedding" vector_cosine_ops\)/);
    expect(pre).not.toMatch(/USING hnsw/i);
    for (const sql of [pre, post, verify, down]) {
      expect(sql).not.toMatch(/ADD VALUE/i);
    }
  });

  it("verify.sql raises when a kb table has RLS disabled and checks indexes and triggers", () => {
    expect(verify).toContain("relrowsecurity");
    expect(verify).toContain("RAISE EXCEPTION");
    for (const table of KB_TABLES) expect(verify).toContain(`'${table}'`);
    for (const name of [
      "kb_pages_short_id_key",
      "kb_page_versions_one_open_per_page_idx",
      "kb_pages_short_id_immutable",
      "kb_pages_space_immutable",
      "kb_page_versions_closed_frozen",
    ]) {
      expect(verify).toContain(name);
    }
  });

  it("uses tenant-consistent composite foreign keys for every kb to kb reference", () => {
    const composite: Array<[string, string, string]> = [
      ["kb_page_versions", "page_id", "kb_pages"],
      ["kb_page_revisions", "page_id", "kb_pages"],
      ["kb_attachments", "page_id", "kb_pages"],
      ["kb_links", "source_page_id", "kb_pages"],
      ["kb_links", "target_page_id", "kb_pages"],
      ["kb_migration_items", "page_id", "kb_pages"],
      ["kb_migration_items", "proposed_space_id", "kb_spaces"],
      ["kb_migration_folders", "page_id", "kb_pages"],
    ];
    for (const [table, col, ref] of composite) {
      expect(pre).toContain(
        `ADD CONSTRAINT "${table}_${col}_tenant_id_fkey" FOREIGN KEY ("${col}", "tenant_id") REFERENCES public."${ref}"("id", "tenant_id")`,
      );
    }
    expect(pre).toMatch(/"kb_pages_id_tenant_id_key" ON public\."kb_pages"\("id", "tenant_id"\)/);
    // events outlive the purge of a page: no foreign key
    expect(pre).not.toMatch(/ALTER TABLE public\."kb_page_events" ADD CONSTRAINT/);
    // space foreign keys never cascade updates
    expect(pre).toMatch(/"kb_pages_space_id_tenant_id_fkey"[^;]*ON UPDATE NO ACTION/);
    expect(pre).toMatch(/"kb_migration_items_proposed_space_id_tenant_id_fkey"[^;]*ON UPDATE NO ACTION/);
  });

  it("guards spaces, tree, version deletes and truncates with triggers", () => {
    expect(pre).toMatch(/CREATE TRIGGER kb_spaces_guard_update BEFORE UPDATE ON public\."kb_spaces"/);
    expect(pre).toContain("kb.support_unorphan");
    expect(pre).toMatch(/CREATE TRIGGER kb_spaces_check_inbox BEFORE INSERT OR UPDATE OF "inbox_page_id"/);
    expect(pre).toContain('"kb_spaces_inbox_personal_check" CHECK ("inbox_page_id" IS NULL OR "kind" = \'personal\')');
    expect(pre).toMatch(/CREATE TRIGGER kb_pages_no_cycle BEFORE INSERT OR UPDATE OF "parent_id" ON public\."kb_pages"/);
    expect(pre).toContain("hops > 64");
    expect(pre).toContain('pg_advisory_xact_lock(hashtextextended(NEW."space_id", 0))');
    expect(pre).toContain("FOR KEY SHARE");
    expect(pre).toMatch(/CREATE TRIGGER kb_spaces_guard_delete BEFORE DELETE ON public\."kb_spaces"/);
    expect(pre).toContain('NEW."id" IS DISTINCT FROM OLD."id"');
    expect(pre).toMatch(/CREATE TRIGGER kb_page_versions_guard_delete BEFORE DELETE ON public\."kb_page_versions"/);
    expect(pre).toContain("kb.purge");
    expect(pre).toMatch(/CREATE TRIGGER kb_pages_release_refs BEFORE DELETE ON public\."kb_pages"/);
    for (const table of ["kb_page_versions", "kb_pages", "kb_page_events", "kb_spaces"]) {
      expect(pre).toMatch(new RegExp(`BEFORE TRUNCATE ON public\\."${table}" FOR EACH STATEMENT`));
    }
  });

  it("rejects identity changes on open version rows", () => {
    expect(pre).toContain(
      "to_jsonb(NEW) - ARRAY['title', 'content_md', 'last_save_at', 'closed_at', 'redacted_at']",
    );
    expect(pre).toContain('CHECK ("closed_at" IS NULL OR "closed_at" >= "started_at")');
    expect(pre).toContain("redacted_at cannot be in the future");
  });

  it("declares the bounds and shape CHECKs", () => {
    expect(pre).toContain('char_length("actor_client") <= 100');
    expect(pre).toContain('char_length("reason") <= 500');
    expect(pre).toContain("CASE WHEN jsonb_typeof(\"signals\") = 'array' THEN jsonb_array_length(\"signals\") <= 50 ELSE false END");
    expect(pre).toContain("CASE WHEN jsonb_typeof(\"flags\") = 'array' THEN jsonb_array_length(\"flags\") <= 50 ELSE false END");
    expect(pre).toContain("\"type\" ~ '^[a-z][a-z_]{0,29}$'");
    expect(pre).toContain('CHECK ("size_bytes" > 0)');
    expect(pre).toContain('"width" > 0');
    expect(pre).toContain("\"status\" <> 'ready' OR (\"storage_key\" IS NOT NULL AND \"sha256\" IS NOT NULL)");
  });

  it("revokes anon/authenticated guarded by role existence and verifies it", () => {
    expect(pre).toContain("REVOKE ALL ON TABLE public.%I FROM %I");
    expect(pre).toContain("REVOKE ALL ON FUNCTION %s FROM %I");
    expect(pre).toContain("SELECT 1 FROM pg_roles WHERE rolname = r");
    expect(verify).toContain("has_table_privilege");
    expect(verify).toContain("has_function_privilege");
    expect(verify).toContain("rolname IN ('anon', 'authenticated')");
  });

  it("collates positions with C, indexes parent_id and keeps links uniques plain", () => {
    expect(pre).toContain('"position" VARCHAR(64) COLLATE "C" NOT NULL');
    expect(pre).toMatch(/"kb_pages_parent_id_idx" ON public\."kb_pages"\("parent_id"\)/);
    expect(pre).toMatch(/UNIQUE INDEX "kb_links_source_page_id_target_page_id_key" ON public\."kb_links"\("source_page_id", "target_page_id"\);/);
    expect(pre).toMatch(/UNIQUE INDEX "kb_links_source_page_id_target_spec_id_key" ON public\."kb_links"\("source_page_id", "target_spec_id"\);/);
    expect(pre).not.toContain("kb_links_source_target_page_idx");
    expect(pre).not.toContain("kb_page_versions_open_last_save_idx");
  });

  it("defaults updated_at in SQL for spaces, pages and migration items", () => {
    for (const table of ["kb_spaces", "kb_pages", "kb_migration_items"]) {
      const body = new RegExp(`CREATE TABLE public\\."${table}" \\(([^;]*?)\\);`).exec(pre)?.[1] ?? "";
      expect(body).toContain('"updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP');
    }
  });

  it("verify.sql probes the behaviors in rolled-back sub-blocks", () => {
    for (const probe of [
      "a short_id update was accepted",
      "a page space change was accepted",
      "a page cycle was accepted",
      "two open version rows for one page were accepted",
      "a last_save_at update of a closed version was accepted",
      "a direct delete of a version row was accepted",
      "a space owner change was accepted",
      "un-orphaning without the support flag was accepted",
      "two live root siblings with one position were accepted",
      "the page purge left",
      "a space id change was accepted",
      "a space delete without kb.purge was accepted",
      "a future redacted_at on an open version row was accepted",
      "a scalar signals value was accepted",
    ]) {
      expect(verify).toContain(probe);
    }
    expect(verify).toContain("EXCEPTION WHEN unique_violation");
    expect(verify).toContain("EXCEPTION WHEN restrict_violation");
  });

  it("down.sql drops every kb table and trigger function", () => {
    for (const table of KB_TABLES) expect(down).toContain(`DROP TABLE IF EXISTS public."${table}"`);
    for (const fn of [
      "kb_reject_closed_version_update",
      "kb_guard_version_delete",
      "kb_guard_space_update",
      "kb_guard_space_delete",
      "kb_check_space_inbox",
      "kb_reject_page_cycle",
      "kb_pages_release_refs",
      "kb_reject_truncate",
      "kb_reject_page_space_change",
      "kb_reject_short_id_update",
    ]) {
      expect(down).toContain(`DROP FUNCTION IF EXISTS public.${fn}()`);
    }
  });
});
