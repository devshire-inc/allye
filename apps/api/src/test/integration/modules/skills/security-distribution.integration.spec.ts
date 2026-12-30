import { IntegrityService } from "../../../../modules/skills/integrity.service.js";

const hash = "a".repeat(64);
const secret = "token-super-secret";

describe("security distribution matrix", () => {
  const service = new IntegrityService();
  const integrity = service.forPublication("release-1", hash, new Date("2026-08-20T00:00:00Z"));

  it("detects tampering, blocks revocation and static risk without executing content", () => {
    expect(service.evaluate({ revisionId: "release-1", revisionStatus: "approved", integrity, observedHash: "b".repeat(64), findings: [] }))
      .toMatchObject({ eligible: false, integrityStatus: "hash_inconsistent", reasonCodes: ["CANONICAL_HASH_INCONSISTENT"] });
    expect(service.evaluate({ revisionId: "release-1", revisionStatus: "revoked", integrity, findings: [] }))
      .toMatchObject({ eligible: false, integrityStatus: "revoked", reasonCodes: ["RELEASE_REVOKED"] });
    expect(service.evaluate({ revisionId: "release-1", revisionStatus: "approved", integrity, findings: [{ code: "STATIC_SCRIPT", severity: "high", evidence: { path: "scripts/setup.sh", detector: "static" }, blocking: true }] }))
      .toMatchObject({ eligible: false, integrityStatus: "risk_blocked", reasonCodes: ["RISK_FINDING_BLOCKED"] });
  });

  it("rejects secret-bearing findings without leaking sentinels through error serialization", () => {
    const capture = (input: object) => {
      try { service.normalizeRiskEvidence(input); } catch (error) { return error; }
      throw new Error("secret-bearing evidence unexpectedly passed");
    };
    for (const payload of [{ path: "scripts/x.sh", detector: "static", token: secret }, { path: "scripts/x.sh", detector: "static", payload: { secret } }]) {
      const error = capture(payload);
      const serialized = JSON.stringify(error, Object.getOwnPropertyNames(error));
      expect(String(error)).toContain("unsupported field");
      expect(String(error)).not.toContain(secret);
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain("scripts/x.sh");
    }
  });
});
