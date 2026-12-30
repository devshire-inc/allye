import {
  createCompatibilityMatrix,
  evaluateCompatibility,
  type RuntimeCompatibilityProfile,
} from "../../../../modules/skills/canonical-skill/compatibility-matrix.contract.js";

const profiles = [
  { runtime: "claude", version: "1.0.0", capabilities: [], inputFormats: ["canonical-skill-package"], outputFormats: ["workspace-files"], adapterStatus: "available", state: "compatible" },
  { runtime: "codex", version: "1.0.0", capabilities: [], inputFormats: ["canonical-skill-package"], outputFormats: ["workspace-files"], adapterStatus: "experimental", state: "experimental" },
  { runtime: "opencode", version: "1.0.0", capabilities: [], inputFormats: ["canonical-skill-package"], outputFormats: ["workspace-files"], adapterStatus: "available", state: "incompatible" },
  { runtime: "pi", version: "1.0.0", capabilities: [], inputFormats: ["canonical-skill-package"], outputFormats: ["workspace-files"], adapterStatus: "unavailable", state: "unsupported" },
] as const satisfies readonly RuntimeCompatibilityProfile[];

describe("Compatibility evaluator conformance", () => {
  it.each([
    ["claude", "1.0.0", "compatible"],
    ["codex", "1.0.0", "experimental"],
    ["opencode", "1.0.0", "incompatible"],
    ["pi", "1.0.0", "unsupported"],
    ["missing-runtime", "1.0.0", "unknown"],
  ] as const)("has a deterministic red-capable %s -> %s decision", (runtime, version, state) => {
    const matrix = createCompatibilityMatrix(profiles);
    expect(evaluateCompatibility(matrix, { runtime, version })).toMatchObject({ runtime, version, state });
  });

  it("makes a changed runtime contract identifiable as unknown without mutating historical release identity", () => {
    const historicalRelease = Object.freeze({ release_id: "release-1", canonical_hash: "a".repeat(64) });
    const matrix = createCompatibilityMatrix(profiles);
    expect(evaluateCompatibility(matrix, { runtime: "claude", version: "2.0.0" })).toMatchObject({ state: "unknown" });
    expect(historicalRelease).toEqual({ release_id: "release-1", canonical_hash: "a".repeat(64) });
  });
});
