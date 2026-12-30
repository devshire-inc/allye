import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("TEMA-2239 SkillRevision canonical release migration artifact", () => {
  const directory = resolve(
    process.cwd(),
    "scripts/migrations/20260817_tema2239_skill_revision_release",
  );
  const up = readFileSync(resolve(directory, "up.sql"), "utf8");
  const down = readFileSync(resolve(directory, "down.sql"), "utf8");
  const predecessor = readFileSync(
    resolve(process.cwd(), "scripts/migrations/20260814_tema2150_skill_lifecycle/up.sql"),
    "utf8",
  );

  it("keeps SkillRevision as the only release identity and enforces its release shape", () => {
    expect(up).not.toContain("SkillRelease");
    expect(up).toContain('UNIQUE ("skill_id", "version")');
    expect(up).toContain("skill_revisions_version_semver_check");
    expect(up).toContain("skill_revisions_content_digest_sha256_check");
    expect(up).toContain("skill_revisions_content_lf_check");
    expect(up).toContain("skills_approved_revision_id_skill_id_fkey");
  });

  it("fails closed before mutation on completed/partial shape, invalid snapshots, collisions, and unexpected predecessor invariants", () => {
    expect(up).toContain("artifact is already applied or partially applied");
    expect(up).toContain("predecessor SkillRevision immutability trigger/function is unexpected");
    expect(up).toContain("existing revision content or digest is not canonical");
    expect(up).toContain("canonical SkillRevision version would be duplicated");
    expect(up).toContain("pg_get_triggerdef");
    expect(up).toContain("pg_get_functiondef");
    expect(up).toContain("content_digest = encode(digest(convert_to(content, 'UTF8'), 'sha256'), 'hex')");
  });

  it("places complete structural preflight before every mutation and owns an exact migration shape", () => {
    const firstMutation = Math.min(
      up.indexOf("INSERT INTO public.skill_revisions"),
      up.indexOf("CREATE OR REPLACE FUNCTION public.enforce_skill_revision_integrity"),
      up.indexOf("UPDATE public.skill_revisions"),
      up.indexOf("ALTER TABLE public.skill_revisions"),
      up.indexOf("CREATE INDEX skill_revisions_skill_id_status_version_idx"),
    );
    const preflightEnd = up.indexOf("-- Idempotent internal-only backfill");
    expect(preflightEnd).toBeGreaterThan(0);
    expect(preflightEnd).toBeLessThan(firstMutation);
    [
      "artifact is already applied or partially applied",
      "predecessor SkillRevision immutability trigger/function is unexpected",
      "existing revision content or digest is not canonical",
      "existing revision version is not SemVer",
      "s.\"scope\" <> 'marketplace'",
      "pg_get_triggerdef(t.oid) LIKE '%BEFORE INSERT%'",
      "pg_get_triggerdef(t.oid) LIKE '%DELETE%'",
      "pg_get_triggerdef(t.oid) LIKE '%UPDATE%'",
      "pg_get_triggerdef(t.oid) LIKE '%EXECUTE FUNCTION enforce_skill_revision_integrity()%'",
    ].forEach((guard) => expect(up.indexOf(guard)).toBeLessThan(preflightEnd));

    const owned = [
      "skill_revisions_version_semver_check",
      "skill_revisions_content_digest_sha256_check",
      "skill_revisions_content_lf_check",
      "skill_revisions_content_digest_matches_content_check",
      "skill_revisions_skill_id_version_key",
      "skill_revisions_skill_id_status_version_idx",
    ];
    owned.forEach((name) => {
      expect(up).toContain(name);
      expect(down).toContain(name);
    });
    expect(down).toContain("expected completed post-up shape is absent");
  });

  it("backfills only internal skills idempotently and creates the required indexes", () => {
    expect(up).toContain('s."scope" <> \'marketplace\'');
    expect(up).toContain("ON CONFLICT (\"skill_id\", \"revision_number\") DO NOTHING");
    expect(up).toContain("skill_revisions_skill_id_status_version_idx");
    expect(up).toContain("skill_revisions_content_digest_idx");
    expect(up).toContain("pgcrypto");
  });

  it("parses exact trigger linkage and restores the normalized TEMA-2150 predecessor function", () => {
    const normalize = (body: string) => body.replace(/--[^\n]*/g, "").replace(/\s+/g, " ").trim();
    const extractFunction = (sql: string) => normalize(
      sql.match(/CREATE OR REPLACE FUNCTION (?:public\.)?enforce_skill_revision_integrity\(\)[\s\S]*?AS \$\$([\s\S]*?)\$\$;/)?.[1] ?? "",
    );
    const predecessorFunction = extractFunction(predecessor);
    const rollbackFunction = extractFunction(down);
    const upFunction = extractFunction(up);
    expect(predecessorFunction).not.toBe("");
    expect(rollbackFunction).toBe(predecessorFunction);
    expect(upFunction).toContain("NEW.version = OLD.version || '.0'");
    expect(upFunction).not.toBe(predecessorFunction);

    const trigger = predecessor.match(/CREATE TRIGGER skill_revision_immutability\s+([\s\S]*?);/i)?.[0] ?? "";
    expect(normalize(trigger)).toBe(normalize(
      "CREATE TRIGGER skill_revision_immutability BEFORE INSERT OR UPDATE OR DELETE ON \"skill_revisions\" FOR EACH ROW EXECUTE FUNCTION enforce_skill_revision_integrity();",
    ));
    [
      "pg_get_triggerdef(t.oid) LIKE '%BEFORE INSERT%'",
      "pg_get_triggerdef(t.oid) LIKE '%DELETE%'",
      "pg_get_triggerdef(t.oid) LIKE '%UPDATE%'",
      "pg_get_triggerdef(t.oid) LIKE '%EXECUTE FUNCTION enforce_skill_revision_integrity()%'",
    ].forEach((guard) => expect(normalize(up)).toContain(normalize(guard)));
  });

  it("defines the TEMA-2240 exact lifecycle extension and fails rollback closed", () => {
    expect(up).toContain("exact initial SkillRevisionStatus labels are required");
    expect(up).toContain("ADD VALUE 'deprecated'");
    expect(up).toContain("ADD VALUE 'revoked'");
    expect(up).toContain("deprecation_reason");
    expect(up).toContain("revocation_reason");
    expect(up).toContain("OLD.status = 'approved' AND NEW.status IN ('deprecated','revoked')");
    expect(up).toContain("OLD.status = 'deprecated' AND NEW.status = 'revoked'");
    expect(up).toContain("revoked SkillRevision is terminal");
    expect(up).toContain("NEW.source_branch IS DISTINCT FROM OLD.source_branch");
    expect(up).toContain("NEW.created_by IS DISTINCT FROM OLD.created_by");
    expect(up).toContain("deprecated SkillRevision requires reason actor and timestamp");
    expect(up).toContain("revoked SkillRevision requires reason actor and timestamp");
    expect(up).toContain("invalid SkillRevision transition");
    expect(up).toContain("OLD.status = 'draft' AND NEW.status = 'in_review'");
    expect(up).toContain("OLD.status = 'in_review' AND NEW.status IN ('approved','rejected')");
    expect(up).toContain("in_review SkillRevision requires submitted timestamp");
    expect(up).toContain("reviewed SkillRevision requires actor and timestamp");
    expect(up).toContain("OLD.status = 'in_review' AND NEW.status = 'approved'");
    expect(up).toContain("OLD.status = 'draft' AND NEW.status = 'approved'");
    expect(up).toContain("published draft requires changelog actor and timestamp");
    expect(down).toContain("TEMA-2240 rollback is fail-closed");
  });

  it("structurally preserves the complete ordered final extension trigger contract", () => {
    const normalize = (body: string) => body.replace(/--[^\n]*/g, "").replace(/\s+/g, " ").trim();
    const finalFunction = Array.from(up.matchAll(
      /CREATE OR REPLACE FUNCTION public\.enforce_skill_revision_integrity\(\)[\s\S]*?AS \$\$([\s\S]*?)\$\$;/g,
    )).at(-1)?.[1];
    expect(finalFunction).toBeDefined();

    const body = normalize(finalFunction!);
    const orderedClauses = [
      "IF TG_OP = 'DELETE' THEN",
      "IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'non-draft skill revisions are immutable and cannot be deleted'; END IF;",
      "IF TG_OP = 'INSERT' THEN",
      "IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'new skill revisions must start in draft'; END IF;",
      "IF OLD.status = 'draft' AND NEW.status = 'draft' THEN RETURN NEW; END IF;",
      "IF NEW.skill_id IS DISTINCT FROM OLD.skill_id",
      "(OLD.status = 'in_review' AND NEW.status = 'approved') OR (OLD.status = 'draft' AND NEW.status = 'approved')",
      "NEW.source_branch IS DISTINCT FROM OLD.source_branch",
      "NEW.created_by IS DISTINCT FROM OLD.created_by",
      "RAISE EXCEPTION 'SkillRevision payload and provenance are immutable after draft';",
      "IF OLD.status = 'draft' AND NEW.status = 'approved' THEN",
      "published draft requires changelog actor and timestamp",
      "IF OLD.status = 'draft' AND NEW.status = 'in_review' THEN",
      "in_review SkillRevision requires submitted timestamp",
      "IF OLD.status = 'in_review' AND NEW.status IN ('approved','rejected') THEN",
      "rejected SkillRevision requires a rejection reason",
      "reviewed SkillRevision requires actor and timestamp",
      "IF OLD.status = 'approved' AND NEW.status IN ('deprecated','revoked') THEN",
      "deprecated SkillRevision requires reason actor and timestamp",
      "revoked SkillRevision requires reason actor and timestamp",
      "IF OLD.status = 'deprecated' AND NEW.status = 'revoked' THEN",
      "IF OLD.status = 'revoked' THEN RAISE EXCEPTION 'revoked SkillRevision is terminal'; END IF;",
      "RAISE EXCEPTION 'invalid SkillRevision transition: % -> %', OLD.status, NEW.status;",
    ];
    let previous = -1;
    for (const clause of orderedClauses) {
      const index = body.indexOf(clause);
      expect(index).toBeGreaterThan(previous);
      previous = index;
    }

    expect(body).toContain("OLD.status = 'in_review' AND NEW.status = 'approved'");
    expect(body).toContain("OLD.status = 'draft' AND NEW.status = 'approved'");
    expect(body).not.toContain("NEW.status <> 'approved'");
    expect(down).toContain("TEMA-2240 rollback is fail-closed");
    expect(down).toContain("lifecycle extension requires an explicit retention migration");
  });

  it("is an inspection-only artifact with a guarded rollback", () => {
    expect(up).toContain("Do not execute this artifact");
    expect(down).toContain("rollback identity guard failed");
    expect(down).toContain("expected completed post-up shape is absent");
    expect(down).toContain("skill_revisions_content_digest_matches_content_check");
    expect(down).toContain("CREATE OR REPLACE FUNCTION public.enforce_skill_revision_integrity()");
    expect(down).toContain("NEW.version IS DISTINCT FROM OLD.version AND NEW.status <> 'approved'");
    expect(down).not.toContain("DROP TABLE");
  });
});
