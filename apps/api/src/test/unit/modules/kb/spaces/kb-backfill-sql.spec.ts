import * as fs from "fs";
import * as path from "path";

// Structural proof of the kb_backfill_spaces migration (ALY-42.2). Real behavior is proven on a
// database in ALY-42.16 (CI); this pins what the SQL declares.
const MIGRATIONS = path.resolve(__dirname, "../../../../../../db/migrations");
const squash = (s: string) => s.replace(/\s+/g, " ");

describe("kb_backfill_spaces migration", () => {
  const folders = fs.readdirSync(MIGRATIONS).filter((n) => /^\d{12}_kb_backfill_spaces$/.test(n));
  const kbCore = fs.readdirSync(MIGRATIONS).find((n) => /^\d{12}_kb_core$/.test(n))!;
  const dir = path.join(MIGRATIONS, folders[0] ?? "missing");
  let sql: string;

  beforeAll(() => {
    sql = squash(fs.readFileSync(path.join(dir, "00_backfill_spaces.post.sql"), "utf8"));
  });

  it("is a single post-only folder stamped after kb_core", () => {
    expect(folders).toHaveLength(1);
    expect(folders[0] > kbCore).toBe(true);
    const sqlFiles = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    expect(sqlFiles).toEqual(["00_backfill_spaces.post.sql", "verify.sql"]);
  });

  it("keeps the partial-index predicates of the migrated database", () => {
    expect(sql).toContain(`ON CONFLICT ("tenant_id") WHERE "kind" = 'company' DO NOTHING`);
    expect(sql).toContain(`ON CONFLICT ("project_id") WHERE "kind" = 'project' DO NOTHING`);
  });

  it("takes the tenant from the project and skips deleted projects and deleted teams", () => {
    expect(sql).toContain('p."tenant_id"');
    expect(sql).toContain('JOIN public."teams" t ON t."id" = p."team_id" AND t."tenant_id" = p."tenant_id" AND t."deleted_at" IS NULL');
    expect(sql).toContain('p."deleted_at" IS NULL');
  });

  it("never creates personal spaces and never rewrites or deletes rows", () => {
    expect(sql).not.toContain("'personal'");
    expect(sql).not.toMatch(/DO UPDATE|UPDATE public|DELETE FROM/);
  });
});
