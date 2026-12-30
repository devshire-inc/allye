import { Test } from "@nestjs/testing";
import {
  COMPATIBILITY_MATRIX_V1,
  COMPATIBILITY_MATRIX_V1_PROFILES,
  COMPATIBILITY_MATRIX_V1_PROVIDER,
} from "../../../../modules/skills/canonical-skill/compatibility-matrix.v1.js";
import { SkillDistributionGateService } from "../../../../modules/skills/skill-distribution-gate.service.js";

const artifact = {
  packageDigest: "b".repeat(64),
  expectedHash: "b".repeat(64),
  validationResult: { valid: true },
};

const request = (runtime: string, runtimeVersion = "1.0.0", allowExperimental = false) => ({
  runtime,
  runtimeVersion,
  requiredCapabilities: ["instructions"],
  inputFormat: "canonical-skill-package" as const,
  outputFormat: "workspace-files" as const,
  allowExperimental,
});

describe("authoritative CompatibilityMatrix v1", () => {
  it("exports the single typed v1 profiles for Claude, Codex, OpenCode, and Pi", () => {
    expect(COMPATIBILITY_MATRIX_V1).toMatchObject({ contractVersion: "1.0" });
    expect(COMPATIBILITY_MATRIX_V1.profiles).toEqual(expect.arrayContaining([
      expect.objectContaining({ runtime: "claude", version: "1.0.0", state: "compatible", adapterStatus: "available" }),
      expect.objectContaining({ runtime: "codex", version: "1.0.0", state: "experimental", adapterStatus: "experimental" }),
      expect.objectContaining({ runtime: "opencode", version: "1.0.0", state: "incompatible", adapterStatus: "available" }),
      expect.objectContaining({ runtime: "pi", version: "1.0.0", state: "unsupported", adapterStatus: "unavailable" }),
    ]));
  });

  it("pins both profile versions: frozen 1.0.0 and the added 1.1.0 for every API runtime", () => {
    const pinned = COMPATIBILITY_MATRIX_V1.profiles.map(({ runtime, version, state, adapterStatus }) => ({ runtime, version, state, adapterStatus }));

    expect(pinned).toEqual([
      { runtime: "claude", version: "1.0.0", state: "compatible", adapterStatus: "available" },
      { runtime: "claude", version: "1.1.0", state: "compatible", adapterStatus: "available" },
      { runtime: "codex", version: "1.0.0", state: "experimental", adapterStatus: "experimental" },
      { runtime: "codex", version: "1.1.0", state: "experimental", adapterStatus: "available" },
      { runtime: "opencode", version: "1.0.0", state: "incompatible", adapterStatus: "available" },
      { runtime: "opencode", version: "1.1.0", state: "experimental", adapterStatus: "available" },
      { runtime: "pi", version: "1.0.0", state: "unsupported", adapterStatus: "unavailable" },
      { runtime: "pi", version: "1.1.0", state: "compatible", adapterStatus: "available" },
    ]);
  });

  it("keeps each runtime's 1.0.0 capabilities and formats on its 1.1.0 profile", () => {
    for (const runtime of ["claude", "codex", "opencode", "pi"]) {
      const v1 = COMPATIBILITY_MATRIX_V1.profiles.find((profile) => profile.runtime === runtime && profile.version === "1.0.0");
      const v11 = COMPATIBILITY_MATRIX_V1.profiles.find((profile) => profile.runtime === runtime && profile.version === "1.1.0");
      expect(v11).toBeDefined();
      expect(v11?.capabilities).toEqual(v1?.capabilities);
      expect(v11?.inputFormats).toEqual(v1?.inputFormats);
      expect(v11?.outputFormats).toEqual(v1?.outputFormats);
    }
  });

  it("evaluates 1.1.0 per runtime and keeps 1.0.0 results and unknown blocking unchanged", async () => {
    const module = await Test.createTestingModule({
      providers: [COMPATIBILITY_MATRIX_V1_PROVIDER, SkillDistributionGateService],
    }).compile();
    const gate = module.get(SkillDistributionGateService);
    const codexExperimental = gate.evaluate({ request: request("codex", "1.0.0", false), artifact });

    expect(gate.evaluate({ request: request("opencode", "1.1.0", true), artifact }))
      .toMatchObject({ allowed: true, adapter: "opencode-workspace", adapterVersion: "1.1.0", compatibility: { state: "experimental" } });
    const opencodeWithoutPolicy = gate.evaluate({ request: request("opencode", "1.1.0", false), artifact });
    expect(opencodeWithoutPolicy).toMatchObject({ allowed: false, code: codexExperimental.code, diagnostic: codexExperimental.diagnostic });
    expect(opencodeWithoutPolicy.code).toBe("SKILL_DISTRIBUTION_EXPERIMENTAL_POLICY_REQUIRED");
    expect(gate.evaluate({ request: request("pi", "1.1.0", false), artifact }))
      .toMatchObject({ allowed: true, adapter: "pi-workspace", compatibility: { state: "compatible", adapterStatus: "available" } });
    expect(gate.evaluate({ request: request("claude", "1.1.0", false), artifact }))
      .toMatchObject({ allowed: true, compatibility: { state: "compatible" } });
    expect(gate.evaluate({ request: request("codex", "1.1.0", false), artifact }))
      .toMatchObject({ allowed: false, code: "SKILL_DISTRIBUTION_EXPERIMENTAL_POLICY_REQUIRED" });
    expect(gate.evaluate({ request: request("codex", "1.1.0", true), artifact }))
      .toMatchObject({ allowed: true, compatibility: { state: "experimental", adapterStatus: "available" } });

    expect(gate.evaluate({ request: request("claude", "1.0.0"), artifact })).toMatchObject({ allowed: true });
    expect(codexExperimental).toMatchObject({ allowed: false, code: "SKILL_DISTRIBUTION_EXPERIMENTAL_POLICY_REQUIRED" });
    expect(gate.evaluate({ request: request("opencode", "1.0.0", true), artifact }))
      .toMatchObject({ allowed: false, code: "SKILL_DISTRIBUTION_COMPATIBILITY_INCOMPATIBLE" });
    expect(gate.evaluate({ request: request("pi", "1.0.0", true), artifact }))
      .toMatchObject({ allowed: false, code: "SKILL_DISTRIBUTION_COMPATIBILITY_UNSUPPORTED" });

    expect(gate.evaluate({ request: request("pi", "1.2.0", true), artifact }))
      .toMatchObject({ allowed: false, code: "SKILL_DISTRIBUTION_COMPATIBILITY_UNKNOWN" });
    expect(gate.evaluate({ request: request("omp", "1.1.0", true), artifact }))
      .toMatchObject({ allowed: false, code: "SKILL_DISTRIBUTION_COMPATIBILITY_UNKNOWN" });
  });

  it("exports a deep-frozen v1 snapshot so in-process consumers cannot mutate policy", () => {
    const profile = COMPATIBILITY_MATRIX_V1.profiles[0];

    expect(Object.isFrozen(COMPATIBILITY_MATRIX_V1_PROFILES)).toBe(true);
    expect(Object.isFrozen(COMPATIBILITY_MATRIX_V1)).toBe(true);
    expect(Object.isFrozen(COMPATIBILITY_MATRIX_V1.profiles)).toBe(true);
    expect(Object.isFrozen(profile)).toBe(true);
    expect(Object.isFrozen(profile.capabilities)).toBe(true);
    expect(Object.isFrozen(profile.inputFormats)).toBe(true);
    expect(Object.isFrozen(profile.outputFormats)).toBe(true);
    expect(Reflect.set(profile, "state", "unsupported")).toBe(false);
    expect(Reflect.set(profile.capabilities, 0, "forged")).toBe(false);
  });

  it("injects the authoritative v1 matrix into the API gate", async () => {
    const module = await Test.createTestingModule({
      providers: [COMPATIBILITY_MATRIX_V1_PROVIDER, SkillDistributionGateService],
    }).compile();
    const gate = module.get(SkillDistributionGateService);

    expect(gate.evaluate({ request: request("claude"), artifact }))
      .toMatchObject({ allowed: true, compatibility: { state: "compatible" } });
    expect(gate.evaluate({ request: request("missing"), artifact }))
      .toMatchObject({ allowed: false, code: "SKILL_DISTRIBUTION_COMPATIBILITY_UNKNOWN" });
    expect(gate.evaluate({ request: request("codex"), artifact }))
      .toMatchObject({ allowed: false, code: "SKILL_DISTRIBUTION_EXPERIMENTAL_POLICY_REQUIRED" });
    expect(gate.evaluate({ request: request("codex", "1.0.0", true), artifact }))
      .toMatchObject({ allowed: true, compatibility: { state: "experimental" } });
  });
});
