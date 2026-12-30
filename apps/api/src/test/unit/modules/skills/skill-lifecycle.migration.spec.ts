import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("TEMA-2150 lifecycle migration snapshot", () => {
  const sql = readFileSync(
    resolve(process.cwd(), "scripts/migrations/20260814_tema2150_skill_lifecycle/up.sql"),
    "utf8",
  );

  it("protects revisions at the persistence boundary", () => {
    expect(sql).toContain("CREATE TRIGGER skill_revision_immutability");
    expect(sql).toContain("non-draft skill revisions are immutable and cannot be deleted");
    expect(sql).toContain("new skill revisions must start in draft");
    expect(sql).toContain("invalid SkillRevision transition");
    expect(sql).toContain("NEW.content IS DISTINCT FROM OLD.content");
    expect(sql).toContain("NEW.content_digest IS DISTINCT FROM OLD.content_digest");
    expect(sql).toContain("NEW.origin_kind IS DISTINCT FROM OLD.origin_kind");
    expect(sql).toContain("NEW.reviewer_id");
  });

  it("keeps the approved pointer and rejected-history guards", () => {
    expect(sql).toContain("skills_approved_revision_invariant");
    expect(sql).toContain("revision_status <> 'approved'");
    expect(sql).toContain("status <> 'approved' AND EXISTS");
  });
});

describe("TEMA-2259 SkillSubmission migration snapshot", () => {
  const sql = readFileSync(
    resolve(process.cwd(), "scripts/migrations/20260816_tema2259_skill_submissions/up.sql"),
    "utf8",
  );

  it("creates immutable submissions with scope/container and release constraints", () => {
    expect(sql).toMatch(/BEGIN;[\s\S]*CREATE TYPE public\."SkillSubmissionStatus"/);
    expect(sql).toContain('CREATE TABLE public."skill_submissions"');
    expect(sql).toContain('FOREIGN KEY ("revision_id", "skill_id") REFERENCES public."skill_revisions"');
    expect(sql).toContain("skill_scope NOT IN ('team', 'organization')");
    expect(sql).toContain("Skill team container does not belong to Skill tenant");
    expect(sql).toContain("SkillSubmission scope/container does not match Skill");
    expect(sql).toContain("parent column type/nullability shape is unexpected");
    expect(sql).toContain("SkillScope labels/order are unexpected");
    expect(sql).toContain("SkillRevision identity index is missing");
    expect(sql).toContain("SkillSubmission snapshot does not match SkillRevision");
    expect(sql).toContain("content_digest");
  });

  it("guards insert/update invariants, pending uniqueness and rollback", () => {
    expect(sql).toContain("skill_submissions_one_pending_per_skill_idx");
    expect(sql).toContain('WHERE "status" = \'pending\'');
    expect(sql).toContain("BEFORE INSERT OR UPDATE ON public.\"skill_submissions\"");
    expect(sql).toContain("pending SkillSubmission must reference a draft revision");
    expect(sql).toContain("approved SkillSubmission must reference the approved current revision");
    expect(sql).toContain("pending SkillSubmission cannot have decision metadata");
    expect(sql).toContain("decided SkillSubmission is immutable");
    expect(sql).toContain('NEW."created_at" IS DISTINCT FROM OLD."created_at"');
    expect(sql).toContain('NEW."updated_at" IS DISTINCT FROM OLD."updated_at"');
    const down = readFileSync(
      resolve(process.cwd(), "scripts/migrations/20260816_tema2259_skill_submissions/down.sql"),
      "utf8",
    );
    expect(down).toMatch(/BEGIN;[\s\S]*DROP TABLE public\."skill_submissions" RESTRICT;[\s\S]*COMMIT;/);
    expect(down).toContain("rollback identity guard failed");
    expect(down).toContain("expected_columns TEXT[]");
    expect(down).toContain("submission column shape is unexpected");
    expect(down).toContain("submission constraints are unexpected");
    expect(down).toContain("submission indexes are unexpected");
    expect(down).toContain("to_regprocedure('public.enforce_skill_submission_invariants()')");
    expect(down).toContain("pg_get_triggerdef");
    expect(down).toContain("invariant function definition is unexpected");
    expect(down).toContain("invariant trigger definition is unexpected");
    expect(down).toContain("DROP TYPE public.\"SkillSubmissionStatus\" RESTRICT");
  });
});
