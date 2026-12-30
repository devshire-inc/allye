import { PrismaClient } from "@prisma/client";
import { applyKbCore, kbDatabaseConfigured, verifyKbCore } from "./kb-db.harness.js";

/**
 * The gate of the kb real-database suites (ALY-42.16). In CI (`CI` set) this file FAILS when the database
 * URL is not configured or when the kb_core objects are not present after the harness ran, so a CI run
 * can never go green by skipping the suites that prove AC-01, AC-07, AC-08, AC-39, AC-56 and AC-57.
 * Locally, without a database, it is skipped like every other real-database suite.
 */
describe("kb real-database requirements (ALY-42.16)", () => {
  if (!kbDatabaseConfigured()) {
    if (process.env.CI) {
      it("OAUTH_DATABASE_URL (and DATABASE_URL) are set in CI: the kb suites are never skipped there", () => {
        throw new Error("OAUTH_DATABASE_URL is required for the kb real-database integration suites in CI");
      });
    } else {
      it.skip("needs OAUTH_DATABASE_URL (skipped locally without a database)", () => undefined);
    }
    return;
  }

  let prisma: PrismaClient;

  beforeAll(async () => {
    prisma = new PrismaClient();
    await prisma.$connect();
  }, 60_000);

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("DATABASE_URL and OAUTH_DATABASE_URL are the same loopback disposable database the harness may change", () => {
    expect(process.env.DATABASE_URL).toBe(process.env.OAUTH_DATABASE_URL);
    const url = new URL(process.env.OAUTH_DATABASE_URL as string);
    expect(["127.0.0.1", "[::1]"]).toContain(url.hostname);
    expect(url.pathname).toMatch(/^\/[a-z0-9_]+_oauth_test$/);
  });

  it("the harness applies (or finds) every kb_core object and verify.sql passes", async () => {
    const applied = await applyKbCore();
    expect({ present: applied.present, error: applied.error }).toEqual({ present: true, error: undefined });
    expect(await verifyKbCore()).toBeNull();
    // a second run is a no-op (idempotent)
    const again = await applyKbCore();
    expect(again).toMatchObject({ present: true, changed: 0 });
  }, 180_000);

  it("the objects a `prisma db push` database lacks are present by name", async () => {
    const indexes = await prisma.$queryRaw<Array<{ indexname: string }>>`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname LIKE ${"kb\\_%"}`;
    const have = new Set(indexes.map((r) => r.indexname));
    for (const name of [
      "kb_spaces_one_company_per_tenant_idx", "kb_spaces_one_per_project_idx", "kb_spaces_one_personal_per_owner_idx",
      "kb_pages_sibling_position_idx", "kb_pages_root_position_idx", "kb_pages_index_dirty_idx",
      "kb_page_versions_one_open_per_page_idx", "kb_page_versions_open_session_idx", "kb_chunks_tsv_idx",
    ]) {
      expect({ name, present: have.has(name) }).toEqual({ name, present: true });
    }
    const triggers = await prisma.$queryRaw<Array<{ tgname: string }>>`
      SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE ${"kb\\_%"}`;
    expect(triggers.length).toBeGreaterThanOrEqual(13);
    const checks = await prisma.$queryRaw<Array<{ conname: string }>>`
      SELECT conname FROM pg_constraint WHERE contype = 'c' AND conname LIKE ${"kb\\_%"}`;
    const checkNames = new Set(checks.map((r) => r.conname));
    for (const name of [
      "kb_spaces_kind_shape_check", "kb_spaces_inbox_personal_check", "kb_pages_short_id_length_check",
      "kb_pages_not_own_parent_check", "kb_page_versions_closed_after_start_check", "kb_page_events_type_check",
      "kb_links_one_target_check", "kb_attachments_ready_check", "kb_embedding_state_single_row_check",
      "kb_migration_items_signals_check",
    ]) {
      expect({ name, present: checkNames.has(name) }).toEqual({ name, present: true });
    }
    const collation = await prisma.$queryRaw<Array<{ collname: string }>>`
      SELECT c.collname FROM pg_attribute a JOIN pg_collation c ON c.oid = a.attcollation
       WHERE a.attrelid = to_regclass('public.kb_pages') AND a.attname = 'position'`;
    expect(collation[0]?.collname).toBe("C");
    const generated = await prisma.$queryRaw<Array<{ is_generated: string }>>`
      SELECT is_generated FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'kb_chunks' AND column_name = 'tsv'`;
    expect(generated[0]?.is_generated).toBe("ALWAYS");
    const state = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM kb_embedding_state`;
    expect(state[0].n).toBe(1);
  });
});
