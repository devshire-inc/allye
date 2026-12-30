import {
  createCompatibilityMatrix,
  type CompatibilityMatrix,
} from "../../../../modules/skills/canonical-skill/compatibility-matrix.contract.js";
import {
  evaluateDistributionGate,
} from "../../../../modules/skills/skill-distribution-gate.service.js";

const packageDigest = "b".repeat(64);

const matrix = (state: "compatible" | "experimental" | "incompatible" | "unsupported", adapterStatus: "available" | "experimental" | "unavailable" = "available"): CompatibilityMatrix =>
  createCompatibilityMatrix([{
    runtime: "codex",
    version: "1.0.0",
    capabilities: ["instructions"],
    inputFormats: ["canonical-skill-package"],
    outputFormats: ["workspace-files"],
    adapterStatus,
    state,
  }]);

const input = (overrides: Partial<Parameters<typeof evaluateDistributionGate>[0]> = {}) => ({
  matrix: matrix("compatible"),
  request: {
    runtime: "codex",
    runtimeVersion: "1.0.0",
    requiredCapabilities: ["instructions"],
    inputFormat: "canonical-skill-package" as const,
    outputFormat: "workspace-files" as const,
    allowExperimental: false,
  },
  artifact: { packageDigest, expectedHash: packageDigest, validationResult: { valid: true } },
  ...overrides,
});

describe("Skill distribution gate", () => {
  it("allows only a compatible available adapter with a valid immutable artifact", () => {
    const result = evaluateDistributionGate(input());

    expect(result).toEqual(expect.objectContaining({
      allowed: true,
      code: null,
      compatibility: expect.objectContaining({ state: "compatible", adapterStatus: "available" }),
    }));
  });

  it.each([
    ["unsupported", "SKILL_DISTRIBUTION_COMPATIBILITY_UNSUPPORTED"],
    ["incompatible", "SKILL_DISTRIBUTION_COMPATIBILITY_INCOMPATIBLE"],
  ] as const)("blocks %s compatibility with an explicit reason before any distribution", (state, code) => {
    const result = evaluateDistributionGate(input({ matrix: matrix(state) }));

    expect(result).toMatchObject({ allowed: false, code });
  });

  it("blocks an unknown runtime/version with an explicit reason", () => {
    const result = evaluateDistributionGate(input({ matrix: createCompatibilityMatrix([]) }));

    expect(result).toMatchObject({ allowed: false, code: "SKILL_DISTRIBUTION_COMPATIBILITY_UNKNOWN" });
  });

  it("requires explicit policy acknowledgement for experimental state or adapter", () => {
    expect(evaluateDistributionGate(input({ matrix: matrix("experimental") })))
      .toMatchObject({ allowed: false, code: "SKILL_DISTRIBUTION_EXPERIMENTAL_POLICY_REQUIRED" });
    expect(evaluateDistributionGate(input({ matrix: matrix("experimental"), request: { ...input().request, allowExperimental: true } })))
      .toMatchObject({ allowed: true });
    expect(evaluateDistributionGate(input({ matrix: matrix("compatible", "experimental") })))
      .toMatchObject({ allowed: false, code: "SKILL_DISTRIBUTION_EXPERIMENTAL_POLICY_REQUIRED" });
    expect(evaluateDistributionGate(input({
      matrix: matrix("compatible", "experimental"),
      request: { ...input().request, allowExperimental: true },
    }))).toMatchObject({ allowed: true });
  });

  it("blocks unavailable adapters and invalid or divergent artifact hash evidence", () => {
    expect(evaluateDistributionGate(input({ matrix: matrix("compatible", "unavailable") })))
      .toMatchObject({ allowed: false, code: "SKILL_DISTRIBUTION_ADAPTER_UNAVAILABLE" });
    expect(evaluateDistributionGate(input({
      matrix: createCompatibilityMatrix([{ ...matrix("compatible").profiles[0], adapterStatus: "unknown" }]),
    }))).toMatchObject({ allowed: false, code: "SKILL_DISTRIBUTION_ADAPTER_UNAVAILABLE" });
    expect(evaluateDistributionGate(input({ artifact: { packageDigest: "not-a-sha256", expectedHash: packageDigest, validationResult: { valid: true } } })))
      .toMatchObject({ allowed: false, code: "SKILL_DISTRIBUTION_ARTIFACT_HASH_INVALID" });
    expect(evaluateDistributionGate(input({ artifact: { packageDigest, expectedHash: packageDigest, validationResult: { valid: false } } })))
      .toMatchObject({ allowed: false, code: "SKILL_DISTRIBUTION_ARTIFACT_INVALID" });
    expect(evaluateDistributionGate(input({ artifact: { packageDigest, expectedHash: "c".repeat(64), validationResult: { valid: true } } })))
      .toMatchObject({ allowed: false, code: "SKILL_DISTRIBUTION_ARTIFACT_HASH_MISMATCH" });
  });

  it("fails closed when the compatibility evaluator rejects a matrix contract", () => {
    const invalidMatrix = { ...matrix("compatible"), contractVersion: "2.0" } as unknown as CompatibilityMatrix;

    expect(evaluateDistributionGate(input({ matrix: invalidMatrix })))
      .toMatchObject({ allowed: false, code: "SKILL_DISTRIBUTION_EVALUATOR_FAILED" });
  });
});
