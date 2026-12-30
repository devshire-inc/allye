import { BadRequestException } from "@nestjs/common";
import { validate } from "class-validator";
import { assertTransition } from "../../../../modules/skills/skill-lifecycle.js";
import { DecideSubmissionDto, ReviewRevisionDto } from "../../../../modules/skills/dto/lifecycle.dto.js";
import {
  calculateSkillDigest,
  canonicalizeSkillContent,
  isCanonicalSkillSemVer,
  nextSkillRevisionVersion,
} from "../../../../modules/skills/infrastructure/skill-lifecycle.repository.js";


describe("skill lifecycle contract", () => {
  it("allows draft review and approval while retaining approved revisions as history", () => {
    expect(() => assertTransition("draft", "in_review")).not.toThrow();
    expect(() => assertTransition("in_review", "approved")).not.toThrow();
    expect(() => assertTransition("approved", "draft")).toThrow(BadRequestException);
  });

  it("requires explicit review before approval", () => {
    expect(() => assertTransition("draft", "approved")).toThrow(BadRequestException);
    expect(() => assertTransition("rejected", "approved")).toThrow(BadRequestException);
    expect(() => assertTransition("rejected", "draft")).not.toThrow();
  });

  it("hashes canonical UTF-8/LF content deterministically", () => {
    expect(canonicalizeSkillContent("a\r\nb\r c")).toBe("a\nb\n c");
    expect(calculateSkillDigest("a\r\nb")).toBe(calculateSkillDigest("a\nb"));
    expect(calculateSkillDigest("a\nb")).toBe("7e18f737311b2dc3b2f269dd78396b0351f14fb66efa879f768cb23181883c78");
  });

  it("rejects noncanonical approval DTO versions while accepting canonical prereleases", async () => {
    const invalidDecision = Object.assign(new DecideSubmissionDto(), { decision: "approved", comment: "Approved", version: "1.2" });
    const invalidReview = Object.assign(new ReviewRevisionDto(), { decision: "approve", version: "1.2.3-01" });
    const validReview = Object.assign(new ReviewRevisionDto(), { decision: "approve", version: "1.2.3-rc.1+build.5" });

    expect((await validate(invalidDecision)).some((error) => error.property === "version")).toBe(true);
    expect((await validate(invalidReview)).some((error) => error.property === "version")).toBe(true);
    expect(await validate(validReview)).toHaveLength(0);
  });

  it("accepts only canonical SemVer release versions and derives a unique next draft version", () => {
    expect(isCanonicalSkillSemVer("1.2.3")).toBe(true);
    expect(isCanonicalSkillSemVer("1.2.3-rc.1+build.5")).toBe(true);
    expect(isCanonicalSkillSemVer("1.2")).toBe(false);
    expect(isCanonicalSkillSemVer("01.2.3")).toBe(false);
    expect(() => nextSkillRevisionVersion("1.2")).toThrow("canonical SemVer");
    expect(nextSkillRevisionVersion("1.2.3-rc.1")).toBe("1.2.4");
  });
});
