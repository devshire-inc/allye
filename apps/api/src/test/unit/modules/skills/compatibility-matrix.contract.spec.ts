import {
  COMPATIBILITY_MATRIX_CONTRACT_VERSION,
  createCompatibilityMatrix,
  evaluateCompatibility,
  type CompatibilityMatrix,
} from "../../../../modules/skills/canonical-skill/compatibility-matrix.contract.js";
import { type CanonicalRelease } from "../../../../modules/skills/canonical-skill/canonical-skill.contract.js";
import {
  COMPATIBILITY_MATRIX_V1,
  COMPATIBILITY_MATRIX_V1_PROFILES,
} from "../../../../modules/skills/canonical-skill/compatibility-matrix.v1.js";

/** Synthetic input validates contract mechanics without copying v1 runtime policy. */
const matrixFixture: CompatibilityMatrix = createCompatibilityMatrix([{
  runtime: "claude",
  version: "test-1",
  capabilities: ["instructions"],
  inputFormats: ["canonical-skill-package"],
  outputFormats: ["workspace-files"],
  adapterStatus: "available",
  state: "compatible",
}]);

const fixtureRequest = { runtime: "claude", version: "test-1" } as const;

describe("CompatibilityMatrix contract", () => {
  it("normalizes the single authoritative v1 source without a duplicated policy fixture", () => {
    expect(COMPATIBILITY_MATRIX_CONTRACT_VERSION).toBe("1.0");
    expect(createCompatibilityMatrix(COMPATIBILITY_MATRIX_V1_PROFILES)).toEqual(COMPATIBILITY_MATRIX_V1);
  });

  it("evaluates every authoritative v1 profile deterministically from the exported source", () => {
    for (const profile of COMPATIBILITY_MATRIX_V1.profiles) {
      expect(evaluateCompatibility(COMPATIBILITY_MATRIX_V1, {
        runtime: profile.runtime,
        version: profile.version,
      })).toEqual({
        contractVersion: "1.0",
        runtime: profile.runtime,
        version: profile.version,
        state: profile.state,
        adapterStatus: profile.adapterStatus,
      });
    }
    expect(evaluateCompatibility(COMPATIBILITY_MATRIX_V1, { runtime: "unknown-runtime", version: "1.0.0" }))
      .toMatchObject({ state: "unknown", adapterStatus: "unknown" });
  });

  it("sorts synthetic non-ASCII capabilities in locale-independent code-unit order", () => {
    const matrix = createCompatibilityMatrix([{
      ...matrixFixture.profiles[0],
      capabilities: ["ä", "z"],
    }]);

    expect(matrix.profiles[0].capabilities).toEqual(["z", "ä"]);
  });

  it("rejects an empty profile version and a duplicate synthetic runtime/version", () => {
    expect(() => createCompatibilityMatrix([{
      ...matrixFixture.profiles[0],
      version: " ",
    }])).toThrow("Compatibility profile version is required");
    expect(() => createCompatibilityMatrix([
      matrixFixture.profiles[0],
      { ...matrixFixture.profiles[0] },
    ])).toThrow("Duplicate compatibility profile: claude@test-1");
  });

  it("rejects an unsupported matrix contract version before evaluating", () => {
    const unsupported = { ...matrixFixture, contractVersion: "2.0" } as unknown as CompatibilityMatrix;

    expect(() => evaluateCompatibility(unsupported, fixtureRequest))
      .toThrow("Unsupported compatibility matrix version: 2.0");
  });

  it("returns incompatible when a synthetic profile cannot meet a capability or format", () => {
    expect(evaluateCompatibility(matrixFixture, {
      ...fixtureRequest,
      requiredCapabilities: ["scripts"],
    })).toMatchObject({ state: "incompatible", adapterStatus: "available" });
    expect(evaluateCompatibility(matrixFixture, {
      ...fixtureRequest,
      inputFormat: "markdown",
    })).toMatchObject({ state: "incompatible", adapterStatus: "available" });
  });

  it("does not duplicate, transform, substitute, or invalidate CanonicalRelease authority", () => {
    const release: CanonicalRelease = {
      release_id: "revision-1",
      version: "2.3.4",
      canonical_hash: "a".repeat(64),
      origin: { repository: "allye/skills" },
      license: "MIT",
      compatibility: { legacy: "metadata" },
      container: { type: "team", id: "team-1" },
    };
    const before = JSON.stringify(release);
    const result = evaluateCompatibility(matrixFixture, fixtureRequest);

    expect(JSON.stringify(release)).toBe(before);
    expect(matrixFixture).not.toHaveProperty("release");
    expect(result).not.toEqual(expect.objectContaining({
      release_id: expect.anything(),
      canonical_hash: expect.anything(),
      content: expect.anything(),
    }));
  });
});
