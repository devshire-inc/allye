import {
  CANONICALIZATION_VERSION,
  IntegrityService,
} from "../../../../modules/skills/integrity.service.js";
import { persistPublishedIntegrity, SkillLifecycleRepository } from "../../../../modules/skills/infrastructure/skill-lifecycle.repository.js";

const hash = "a".repeat(64);
const now = new Date("2026-08-20T12:00:00.000Z");

describe("IntegrityService", () => {
  const service = new IntegrityService();

  it("creates the published canonical digest record for the immutable SkillRevision release", () => {
    expect(service.forPublication("revision-1", hash, now)).toEqual({
      revisionId: "revision-1",
      digestAlgorithm: "sha256",
      canonicalHash: hash,
      canonicalizationVersion: CANONICALIZATION_VERSION,
      calculatedAt: now,
    });
  });

  it("persists the publication digest and algorithm from the existing immutable artifact", async () => {
    const create = jest.fn().mockResolvedValue({ revision_id: "revision-1" });
    const tx = {
      skillRevisionArtifact: { findUnique: jest.fn().mockResolvedValue({ package_digest: hash }) },
      skillRevisionIntegrity: { create },
    };

    await persistPublishedIntegrity(tx, "revision-1", now);

    expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({
      revision_id: "revision-1",
      digest_algorithm: "sha256",
      canonical_hash: hash,
      canonicalization_version: CANONICALIZATION_VERSION,
      calculated_at: now,
    }) });
  });

  it("persists bounded static risk evidence without executing it", async () => {
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const repository = new SkillLifecycleRepository({
      $transaction: async (callback: (tx: unknown) => unknown) => callback({
        skillRevisionIntegrity: { findUnique: jest.fn().mockResolvedValue({ revision_id: "revision-1" }) },
        skillRevisionRiskFinding: { createMany },
      }),
    } as any);

    await repository.recordRiskFindings("revision-1", [{
      code: "STATIC_SCRIPT",
      severity: "high",
      evidence: { path: "scripts/setup.sh", detector: "static" },
      blocking: true,
    }]);

    expect(createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({
      revision_id: "revision-1",
      code: "STATIC_SCRIPT",
      severity: "high",
      evidence: { path: "scripts/setup.sh", detector: "static" },
      blocking: true,
    })] });
  });

  it("blocks a revoked release immediately with its canonical digest still available", () => {
    expect(service.evaluate({
      revisionId: "revision-1",
      revisionStatus: "revoked",
      integrity: service.forPublication("revision-1", hash, now),
      findings: [],
    })).toEqual(expect.objectContaining({
      releaseId: "revision-1",
      canonicalHash: hash,
      eligible: false,
      integrityStatus: "revoked",
      reasonCodes: ["RELEASE_REVOKED"],
    }));
  });

  it.each(["deprecated", "draft", "in_review", "rejected"] as const)("fails closed for a %s release", (revisionStatus) => {
    expect(service.evaluate({
      revisionId: "revision-1",
      revisionStatus,
      integrity: service.forPublication("revision-1", hash, now),
      findings: [],
    })).toMatchObject({
      eligible: false,
      integrityStatus: "release_not_authorized",
      reasonCodes: ["RELEASE_NOT_AUTHORIZED"],
    });
  });

  it("rejects unbounded secret-bearing risk evidence before persistence or projection", () => {
    expect(() => service.normalizeRiskEvidence({
      path: "scripts/setup.sh", detector: "static", token: "sensitive",
    })).toThrow("Risk evidence contains unsupported field");
  });

  it("fails closed for missing, mismatched, or blocking-risk integrity without executing finding evidence", () => {
    expect(service.evaluate({ revisionId: "legacy", revisionStatus: "approved", integrity: null, findings: [] }))
      .toMatchObject({ eligible: false, integrityStatus: "legacy_hash_missing", reasonCodes: ["LEGACY_HASH_MISSING"] });
    expect(service.evaluate({
      revisionId: "revision-1",
      revisionStatus: "approved",
      integrity: service.forPublication("revision-1", hash, now),
      observedHash: "b".repeat(64),
      findings: [],
    })).toMatchObject({ eligible: false, integrityStatus: "hash_inconsistent", reasonCodes: ["CANONICAL_HASH_INCONSISTENT"] });
    expect(service.evaluate({
      revisionId: "revision-1",
      revisionStatus: "approved",
      integrity: service.forPublication("revision-1", hash, now),
      findings: [{ code: "STATIC_SCRIPT", severity: "high", evidence: { path: "scripts/setup.sh", detector: "static" }, blocking: true }],
    })).toMatchObject({ eligible: false, integrityStatus: "risk_blocked", reasonCodes: ["RISK_FINDING_BLOCKED"] });
  });
});
