import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("TEMA-2217 integrity and risk migration", () => {
  const directory = resolve(process.cwd(), "scripts/migrations/20260820_tema2217_skill_integrity_risk");
  const up = readFileSync(resolve(directory, "up.sql"), "utf8");
  const down = readFileSync(resolve(directory, "down.sql"), "utf8");

  it("keeps SkillRevision identity, restrict FKs, and eligibility indexes", () => {
    expect(up).toContain("skill_revision_integrities");
    expect(up).toContain("REFERENCES public.skill_revisions(id) ON DELETE RESTRICT");
    expect(up).toContain("REFERENCES public.skill_revision_integrities(revision_id) ON DELETE RESTRICT");
    expect(up).toContain('CREATE TYPE public."SkillRiskSeverity" AS ENUM');
    expect(up).toContain('severity public."SkillRiskSeverity" NOT NULL');
    expect(up).toContain("SkillRiskSeverity enum already exists or migration is partial");
    expect(up).toContain("digest_algorithm = 'sha256'");
    expect(up).toContain("skill_revision_integrities_canonical_hash_idx");
    expect(up).toContain("skill_revision_risk_findings_revision_blocking_idx");
    expect(up).toContain("skill_revision_risk_findings_revision_severity_idx");
  });

  it("fails closed before partial application and rollback", () => {
    expect(up).toContain("canonical SkillRevision and artifact tables are required");
    expect(up).toContain("integrity/risk tables already exist or migration is partial");
    expect(down).toContain("TEMA-2217 rollback requires an explicit retention migration");
  });
});
