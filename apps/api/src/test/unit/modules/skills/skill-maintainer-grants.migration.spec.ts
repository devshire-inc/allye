import { readFileSync } from "node:fs";
import { join } from "node:path";

const migrationPath = join(
  process.cwd(),
  "scripts/migrations/20260815_tema2188_skill_maintainer_grants/up.sql",
);

const schemaPath = join(process.cwd(), "prisma/schema.prisma");

describe("TEMA-2188 maintainer-grants migration snapshot", () => {
  const migration = readFileSync(migrationPath, "utf8");
  const schema = readFileSync(schemaPath, "utf8");

  it("prohibits hard deletion while audit rows exist (ON DELETE RESTRICT)", () => {
    const auditTable = migration.match(
      /CREATE TABLE "skill_maintainer_grant_audits"[\s\S]*?;\n\nCREATE INDEX/,
    )?.[0];

    expect(auditTable).toBeDefined();
    expect(migration).toContain(
      "This policy does not retain events after deletion.",
    );
    expect(auditTable).toContain('REFERENCES "skills"("id") ON DELETE RESTRICT');
    expect(auditTable).not.toContain('REFERENCES "skills"("id") ON DELETE CASCADE');
    expect(schema).toContain(
      'skill      Skill @relation("SkillMaintainerAudits", fields: [skill_id], references: [id], onDelete: Restrict)',
    );
  });

  it("defines both grant state and append-only audit action in the snapshot", () => {
    expect(migration).toContain('CONSTRAINT "skill_maintainer_grants_skill_id_user_id_key" UNIQUE');
    expect(migration).toContain('CREATE TYPE "SkillMaintainerGrantAction" AS ENUM');
    expect(migration).toContain('"action" "SkillMaintainerGrantAction" NOT NULL');
  });
});
