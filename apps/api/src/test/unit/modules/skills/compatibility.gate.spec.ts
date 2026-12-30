import { createCompatibilityMatrix } from "../../../../modules/skills/canonical-skill/compatibility-matrix.contract.js";
import { evaluateDistributionGate } from "../../../../modules/skills/skill-distribution-gate.service.js";

const hash = "a".repeat(64);
const artifact = Object.freeze({ packageDigest: hash, expectedHash: hash, validationResult: Object.freeze({ valid: true }) });
const matrix = createCompatibilityMatrix([
  { runtime: "claude", version: "1.0.0", capabilities: [], inputFormats: ["canonical-skill-package"], outputFormats: ["workspace-files"], adapterStatus: "available", state: "compatible" },
  { runtime: "codex", version: "1.0.0", capabilities: [], inputFormats: ["canonical-skill-package"], outputFormats: ["workspace-files"], adapterStatus: "unavailable", state: "compatible" },
]);

describe("Compatibility gate conformance", () => {
  it("blocks an unavailable adapter before success and preserves immutable release hash evidence", () => {
    expect(evaluateDistributionGate({ matrix, request: { runtime: "codex", runtimeVersion: "1.0.0", allowExperimental: false }, artifact })).toMatchObject({
      allowed: false, code: "SKILL_DISTRIBUTION_ADAPTER_UNAVAILABLE",
    });
    expect(artifact).toEqual({ packageDigest: hash, expectedHash: hash, validationResult: { valid: true } });
  });

  it("blocks a diverged hash without changing the canonical release evidence", () => {
    expect(evaluateDistributionGate({ matrix, request: { runtime: "claude", runtimeVersion: "1.0.0", allowExperimental: false }, artifact: { ...artifact, expectedHash: "b".repeat(64) } })).toMatchObject({
      allowed: false, code: "SKILL_DISTRIBUTION_ARTIFACT_HASH_MISMATCH",
    });
    expect(artifact.packageDigest).toBe(hash);
  });
});
