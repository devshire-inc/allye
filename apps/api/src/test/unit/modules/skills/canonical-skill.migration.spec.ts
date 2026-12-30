import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createLegacyCanonicalSkillPackage, buildCanonicalSkillManifest } from "../../../../modules/skills/canonical-skill/canonical-skill.contract.js";
import { CanonicalSkillValidator } from "../../../../modules/skills/canonical-skill/canonical-skill.validator.js";

describe("TEMA-2165 inspection migration", () => {
  const sql = readFileSync(join(process.cwd(), "scripts/migrations/20260819_tema2165_canonical_skill_artifacts/up.sql"), "utf8");

  it("is transactional and keeps the source CTE in the single artifact/file backfill statement", () => {
    expect(sql).toMatch(/^--[\s\S]*BEGIN;/);
    expect(sql).toContain("WITH legacy AS");
    expect(sql).toContain("), source AS");
    expect(sql).toContain("), artifacts AS");
    expect(sql).toContain("FROM source\nON CONFLICT (revision_id, path) DO NOTHING;");
    expect(sql).toContain("to_json(canonical_description)::text");
    expect(sql).toContain("jsonb_build_object('kind', origin_kind::text, 'url', source_url)");
    expect(sql).toContain("jsonb_build_object('agents', supported_agents)");
    expect(sql).toContain("digest(convert_to('SKILL.md', 'UTF8') || decode('00', 'hex') || bytes || decode('00', 'hex'), 'sha256')");
    expect(sql).toContain("jsonb_build_object('contractVersion', '1.0', 'valid', true, 'issues', jsonb_build_array())");
    expect(sql.trim()).toMatch(/COMMIT;$/);
  });

  it("uses the exact valid CRLF-normalized legacy SKILL.md representation", () => {
    const input = createLegacyCanonicalSkillPackage("Legacy Skill", "Legacy description", "line one\r\nline two\r");
    const result = new CanonicalSkillValidator().validate(input);
    const root = input.files[0];
    expect(result.valid).toBe(true);
    expect(root.bytes).toContain("name: legacy-skill\n");
    expect(root.bytes).toContain("line one\nline two\n");
    expect(buildCanonicalSkillManifest(input.files).sha256).toMatch(/^[a-f0-9]{64}$/);
  });
});
