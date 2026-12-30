import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("TEMA-2211 fork release migration contract", () => {
  const migrationDir = join(
    __dirname,
    "../../../../../scripts/migrations/20260815_tema2211_skill_fork_release",
  );

  it("adds only the nullable release pin with an index and immutable revision FK", () => {
    const sql = readFileSync(join(migrationDir, "up.sql"), "utf8");

    expect(sql).toContain('ADD COLUMN "forked_from_revision_id" TEXT');
    expect(sql).toContain('FOREIGN KEY ("forked_from_revision_id")');
    expect(sql).toMatch(/REFERENCES\s+"skill_revisions"\("id"\)\s+ON DELETE RESTRICT/);
    expect(sql).toContain('CREATE INDEX "skills_forked_from_revision_id_idx"');
    expect(sql).not.toMatch(/UPDATE\s+"skills"/i);
    expect(sql).not.toMatch(/fork_count/i);
  });
});
