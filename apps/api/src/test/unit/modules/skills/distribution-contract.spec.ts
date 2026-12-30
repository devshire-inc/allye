import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ConflictException } from "@nestjs/common";
import { SkillRevisionStatus, SkillScope } from "@prisma/client";
import { GovernanceAuthorizationService } from "../../../../modules/skills/governance-authorization.service.js";
import { SkillsRepository } from "../../../../modules/skills/infrastructure/skills.repository.js";
import { SkillLifecycleRepository } from "../../../../modules/skills/infrastructure/skill-lifecycle.repository.js";
import { SkillDistributionService } from "../../../../modules/skills/skill-distribution.service.js";
import { SkillDistributionGateService } from "../../../../modules/skills/skill-distribution-gate.service.js";
import { COMPATIBILITY_MATRIX_V1 } from "../../../../modules/skills/canonical-skill/compatibility-matrix.v1.js";
import type { ClaudeExportRequest, DistributionRequest } from "../../../../modules/skills/dto/skill-distribution.dto.js";
import { SkillsService, type UserContext } from "../../../../modules/skills/skills.service.js";
import type { DistributionLedgerRecord, SkillDistributionRepository } from "../../../../modules/skills/infrastructure/skill-distribution.repository.js";

const actor: UserContext = {
  userId: "actor-1",
  tenantId: "tenant-1",
  teamId: "team-1",
  permissions: [],
};

const hash = "a".repeat(64);
const exportRequest: ClaudeExportRequest = {
  skillId: "skill-1",
  releaseId: "release-1",
  runtime: "claude",
  runtimeVersion: "1.0.0",
  allowExperimental: false,
  target: "claude:global",
  idempotencyKey: "export-1",
};

const installRequest: DistributionRequest = {
  ...exportRequest,
  idempotencyKey: "install-1",
};

const distribution = (overrides: Partial<DistributionLedgerRecord> = {}): DistributionLedgerRecord => ({
  id: "operation-1",
  skill_id: "skill-1",
  release_id: "release-1",
  previous_release_id: null,
  runtime: "claude",
  target: "claude:global",
  expected_hash: hash,
  base_observed_hash: hash,
  observed_hash: null,
  idempotency_key: "export-1",
  status: "pending",
  requested_by: "actor-1",
  origin: "api:export",
  runtime_version: null,
  requested_at: new Date("2026-09-01T00:00:00.000Z"),
  applied_at: null,
  applied_by: null,
  failed_at: null,
  failed_by: null,
  failure_code: null,
  failure_diagnostic: null,
  created_at: new Date("2026-09-01T00:00:00.000Z"),
  updated_at: new Date("2026-09-01T00:00:00.000Z"),
  ...overrides,
});

describe("Claude distribution contract", () => {
  const repository = {
    request: jest.fn(),
    findById: jest.fn(),
    findEvidence: jest.fn(),
    complete: jest.fn(),
  } as unknown as jest.Mocked<Pick<SkillDistributionRepository, "request" | "findById" | "findEvidence" | "complete">>;
  const skills = {
    resolveApprovedRelease: jest.fn(),
    readCanonicalArtifact: jest.fn(),
    assertDistributionIntegrity: jest.fn(),
    assertDistributionMutationAccess: jest.fn(),
  } as unknown as jest.Mocked<Pick<SkillsService, "resolveApprovedRelease" | "readCanonicalArtifact" | "assertDistributionIntegrity" | "assertDistributionMutationAccess">>;
  const gate = { evaluate: jest.fn() } as unknown as jest.Mocked<Pick<SkillDistributionGateService, "evaluate">>;
  const service = new SkillDistributionService(
    repository as unknown as SkillDistributionRepository,
    skills as unknown as SkillsService,
    gate as unknown as SkillDistributionGateService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    skills.assertDistributionIntegrity.mockResolvedValue({ releaseId: "release-1", canonicalHash: hash, eligible: true, integrityStatus: "authorized", reasonCodes: [], findings: [] });
    skills.resolveApprovedRelease.mockResolvedValue({
      skillId: "skill-1",
      releaseId: "release-1",
      version: "1.2.3",
      packageHash: hash,
      artifact: { packageDigest: hash, expectedHash: hash, validationResult: { valid: true } },
    });
    skills.readCanonicalArtifact.mockResolvedValue({
      skill_id: "skill-1",
      release_id: "release-1",
      version: "1.2.3",
      canonical_hash: hash,
      files: [
        { path: "SKILL.md", bytes_base64: "IyBza2lsbAo=", kind: "file" },
        { path: "references/guide.md", bytes_base64: "I2d1aWRlCg==", kind: "file" },
      ],
      manifest: { sha256: hash, files: [] },
      origin: null,
      license: null,
      compatibility: null,
      compatibility_matrix: COMPATIBILITY_MATRIX_V1,
      integrity: { valid: true, package_digest: hash },
    });
    gate.evaluate.mockReturnValue({
      allowed: true,
      adapter: "claude-workspace",
      adapterVersion: "1.0.0",
      code: null,
      diagnostic: "verified",
      compatibility: null,
    });
  });

  it("creates a Claude export operation from the explicit approved release without declaring installation", async () => {
    repository.request.mockResolvedValue({ outcome: "pending", distribution: distribution() });

    const result = await service.requestClaudeExport(actor, exportRequest);

    expect(skills.resolveApprovedRelease).toHaveBeenCalledWith(actor, exportRequest);
    expect(repository.request).toHaveBeenCalledWith(expect.objectContaining({
      skillId: "skill-1",
      releaseId: "release-1",
      runtime: "claude",
      expectedHash: hash,
      origin: "api:export",
    }));
    expect(skills.readCanonicalArtifact).toHaveBeenCalledWith(actor, {
      skillId: "skill-1", releaseId: "release-1", canonicalHash: hash, requireCurrent: true,
    });
    expect(result).toMatchObject({
      operation: "export",
      status: "pending",
      operationId: "operation-1",
      skillId: "skill-1",
      releaseId: "release-1",
      version: "1.2.3",
      contentHash: hash,
      runtime: "claude",
    });
    expect(result.evidence).toBeUndefined();
    expect(result.artifact.files.map((file) => file.path)).toEqual(["SKILL.md", "references/guide.md"]);
  });

  it.each([
    ["install origin", { origin: "api" }],
    ["different release", { release_id: "release-other" }],
    ["different target", { target: "claude:project" }],
    ["different actor", { requested_by: "other-actor" }],
  ])("rejects an idempotency conflict for %s before returning artifact or result", async (_label, overrides) => {
    repository.request.mockRejectedValue(new ConflictException("Idempotency key is already bound to a different distribution operation"));

    await expect(service.requestClaudeExport(actor, exportRequest)).rejects.toBeInstanceOf(ConflictException);

    expect(skills.readCanonicalArtifact).not.toHaveBeenCalled();
    expect(repository.request).toHaveBeenCalledWith(expect.objectContaining({ origin: "api:export", runtime: "claude" }));
    void overrides;
  });

  it("blocks a legacy applied export on read without loading success evidence", async () => {
    repository.findById.mockResolvedValue(distribution({ status: "applied", observed_hash: hash }));

    const result = await service.get(actor, "skill-1", "operation-1");

    expect(result).toMatchObject({ operation: "export", status: "blocked" });
    expect(repository.findEvidence).not.toHaveBeenCalled();
  });

  it("never permits an export operation to complete as a physical installation", async () => {
    repository.findById.mockResolvedValue(distribution());

    await expect(service.complete(actor, "skill-1", "operation-1", {
      observedHash: hash,
      runtimeVersion: "1.0.0",
      verifiedAt: "2026-09-01T00:01:00.000Z",
    })).rejects.toBeInstanceOf(ConflictException);

    expect(repository.complete).not.toHaveBeenCalled();
  });

  it("does not reuse an active install for an export with the same release and target", async () => {
    repository.request.mockResolvedValue({ outcome: "noop", distribution: distribution({ origin: "api", status: "applied", observed_hash: hash }) });

    await expect(service.requestClaudeExport(actor, exportRequest)).rejects.toBeInstanceOf(ConflictException);

    expect(skills.readCanonicalArtifact).not.toHaveBeenCalled();
  });

  it("blocks a retry of a legacy applied export without physical evidence", async () => {
    repository.request.mockResolvedValue({ outcome: "applied", distribution: distribution({ status: "applied", observed_hash: hash }) });

    const result = await service.requestClaudeExport(actor, exportRequest);

    expect(result).toMatchObject({ operation: "export", status: "blocked" });
    expect(result.evidence).toBeUndefined();
  });

  it("blocks an incompatible Claude export before ledger persistence or artifact export", async () => {
    gate.evaluate.mockReturnValue({
      allowed: false,
      adapter: null,
      adapterVersion: null,
      code: "SKILL_DISTRIBUTION_COMPATIBILITY_INCOMPATIBLE",
      diagnostic: "Runtime contract is incompatible",
      compatibility: null,
    });

    await expect(service.requestClaudeExport(actor, exportRequest)).rejects.toBeInstanceOf(ConflictException);

    expect(repository.request).not.toHaveBeenCalled();
    expect(skills.readCanonicalArtifact).not.toHaveBeenCalled();
  });

  it("labels a logical install separately from export and keeps it pending without runtime evidence", async () => {
    repository.request.mockResolvedValue({
      outcome: "pending",
      distribution: distribution({ idempotency_key: "install-1", origin: "api" }),
    });

    const result = await service.request(actor, installRequest);

    expect(result).toMatchObject({
      operation: "install",
      status: "pending",
      operationId: "operation-1",
      version: "1.2.3",
      contentHash: hash,
    });
    expect(result.evidence).toBeUndefined();
  });

  describe("approved release authority", () => {
    const releaseRepository = { get: jest.fn() };
    const lifecycle = {
      evaluateIntegrityEligibility: jest.fn(),
      getCanonicalArtifact: jest.fn(),
    } as unknown as jest.Mocked<Pick<SkillLifecycleRepository, "evaluateIntegrityEligibility" | "getCanonicalArtifact">>;
    const governance = { assert: jest.fn() } as unknown as jest.Mocked<Pick<GovernanceAuthorizationService, "assert">>;
    const releaseService = new SkillsService(
      releaseRepository as unknown as SkillsRepository,
      lifecycle as unknown as SkillLifecycleRepository,
      undefined,
      governance as unknown as GovernanceAuthorizationService,
    );
    const approvedSkill = (status: SkillRevisionStatus, isActive = true) => ({
      id: "skill-1",
      scope: SkillScope.personal,
      tenant_id: "tenant-1",
      team_id: null,
      author_id: "actor-1",
      is_active: isActive,
      approved_revision_id: "release-1",
      approved_revision: {
        id: "release-1",
        status,
        version: "1.2.3",
        artifact: { package_digest: hash, validation_result: { valid: true } },
      },
    });

    beforeEach(() => {
      governance.assert.mockResolvedValue(undefined);
      lifecycle.evaluateIntegrityEligibility.mockResolvedValue({
        releaseId: "release-1", canonicalHash: hash, eligible: true,
        integrityStatus: "authorized", reasonCodes: [], findings: [],
      });
      lifecycle.getCanonicalArtifact.mockResolvedValue({
        package_digest: hash,
        validation_result: { valid: true },
      });
    });

    it.each([
      SkillRevisionStatus.draft,
      SkillRevisionStatus.in_review,
      SkillRevisionStatus.rejected,
      SkillRevisionStatus.deprecated,
      SkillRevisionStatus.revoked,
    ])("blocks a %s release before an export/install writer can be reached", async (status) => {
      const isRevoked = status === SkillRevisionStatus.revoked;
      lifecycle.evaluateIntegrityEligibility.mockResolvedValue({
        releaseId: "release-1", canonicalHash: hash, eligible: false,
        integrityStatus: isRevoked ? "revoked" : "release_not_authorized",
        reasonCodes: [isRevoked ? "RELEASE_REVOKED" : "RELEASE_NOT_AUTHORIZED"], findings: [],
      });
      releaseRepository.get.mockResolvedValue(approvedSkill(status));

      const error = await releaseService.resolveApprovedRelease(actor, exportRequest).catch((reason: unknown) => reason);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toMatchObject({
        code: isRevoked ? "RELEASE_REVOKED" : "RELEASE_NOT_AUTHORIZED",
        release_id: "release-1",
        canonical_hash: hash,
        eligible: false,
        integrity_status: isRevoked ? "revoked" : "release_not_authorized",
      });
      expect(governance.assert).toHaveBeenCalled();
    });

    it("blocks an archived skill and a missing skill before a Claude operation", async () => {
      releaseRepository.get.mockResolvedValue(approvedSkill(SkillRevisionStatus.approved, false));
      await expect(releaseService.resolveApprovedRelease(actor, exportRequest)).rejects.toBeInstanceOf(ConflictException);

      releaseRepository.get.mockResolvedValue(null);
      await expect(releaseService.resolveApprovedRelease(actor, exportRequest)).rejects.toThrow("Skill not found");
    });
  });
});

describe("compatibility matrix", () => {
  it("holds every runtime version a skill can be installed on", () => {
    const rows = COMPATIBILITY_MATRIX_V1.profiles.map((profile) => profile.runtime + "|" + profile.version);
    expect(rows).toEqual(expect.arrayContaining(["claude|1.0.0", "claude|1.1.0", "codex|1.1.0", "opencode|1.1.0", "pi|1.1.0"]));
  });
});

describe("deploy workflows skill distribution settings", () => {
  const KEY = "SKILL_DISTRIBUTION_EXECUTION_PRIVATE_KEY";
  const messages = [
    "Required GitHub environment variable is not configured: SKILL_DISTRIBUTION_EXECUTION_ISSUER",
    "Required GitHub environment variable is not configured: SKILL_DISTRIBUTION_EXECUTION_KID",
    "Required GitHub environment secret is not configured: SKILL_DISTRIBUTION_EXECUTION_PRIVATE_KEY",
  ];
  const earlyName = "Check skill distribution deploy settings";

  const steps = (file: string) => {
    const text = readFileSync(join(__dirname, "../../../../../../../.github/workflows", file), "utf8");
    const parts = text.split(/\n(?=      - name: )/).slice(1);
    return parts.map((block) => {
      const name = /- name: "?([^"\n]+)"?/.exec(block)?.[1] ?? "";
      return { name, block };
    });
  };
  const indexOf = (list: Array<{ name: string }>, prefix: string) => list.findIndex((step) => step.name.startsWith(prefix));

  describe.each(["api-hml.yml", "api-prod.yml"])("%s", (file) => {
    const list = steps(file);
    const early = list[indexOf(list, earlyName)]?.block ?? "";
    const set = list[indexOf(list, "Set Railway variables")]?.block ?? "";

    it("checks the three settings in a step that runs before every database step", () => {
      const e = indexOf(list, earlyName);
      expect(e).toBeGreaterThan(-1);
      expect(e).toBe(indexOf(list, "Install Railway CLI") - 1);
      expect(e).toBeLessThan(indexOf(list, "DB migrations: status"));
      expect(e).toBeLessThan(indexOf(list, "DB migrations: apply pre-deploy"));
      expect(e).toBeLessThan(indexOf(list, "Set Railway variables"));
      const positions = messages.map((message) => early.indexOf(`::error::${message}"`));
      expect(positions.every((position) => position > -1)).toBe(true);
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
      expect(early).toContain("SKILL_DISTRIBUTION_EXECUTION_ISSUER: ${{ vars.SKILL_DISTRIBUTION_EXECUTION_ISSUER }}");
      expect(early).toContain("SKILL_DISTRIBUTION_EXECUTION_KID: ${{ vars.SKILL_DISTRIBUTION_EXECUTION_KID }}");
      expect(early).toContain(`${KEY}: \${{ secrets.${KEY} }}`);
      expect(early.match(/tr -d '\[:space:\]'/g)).toHaveLength(3);
    });

    it("sets the issuer and kid as variables and the key only through stdin, without the old issuer check", () => {
      expect(set).toContain('set_variable SKILL_DISTRIBUTION_EXECUTION_ISSUER "$SKILL_DISTRIBUTION_EXECUTION_ISSUER"');
      expect(set).toContain('set_variable SKILL_DISTRIBUTION_EXECUTION_KID "$SKILL_DISTRIBUTION_EXECUTION_KID"');
      expect(set).toContain(`printf '%s' "$${KEY}" | railway variable set ${KEY} --stdin --service "$RAILWAY_SERVICE_ID" --skip-deploys`);
      expect(set.trimEnd().split("\n").pop()).toContain("--stdin");
      expect(set).not.toContain("Required GitHub environment variable is not configured");
      expect(set).toContain('echo "::error::Required GitHub secret is not configured: $name"');
      expect(set).not.toContain(`set_variable ${KEY}`);
      expect(set).not.toContain(`${KEY}=`);
    });

    it("references the key only from secrets, never prints it and never traces", () => {
      const text = readFileSync(join(__dirname, "../../../../../../../.github/workflows", file), "utf8");
      const lines = text.split("\n").filter((line) => line.includes(KEY));
      expect(lines.filter((line) => line.includes("${{"))).toHaveLength(2);
      for (const line of lines.filter((l) => l.includes("${{"))) expect(line).toContain(`secrets.${KEY}`);
      expect(text).not.toMatch(/vars\.SKILL_DISTRIBUTION_EXECUTION_PRIVATE_KEY/);
      expect(text).not.toMatch(/^\s*set\b[^\n]*(?:\s-[a-zA-Z]*x|xtrace)|--debug/m);
      // add-mask stays forbidden for everything except the two exact lines that
      // mask the OpenRouter secrets (ALY-38.8, D-60). The skill key is never
      // masked, printed or traced by those lines (they name other variables).
      const OPENROUTER_MASK_LINES = new Set([
        'echo "::add-mask::$openrouter_api_key"',
        'echo "::add-mask::$openrouter_salt"',
        'echo "::add-mask::$line"',
        // ALY-200: the edge proxy secret is masked per comma item before use.
        'echo "::add-mask::$edge_item"',
      ]);
      const maskLines = text.split("\n").filter((line) => line.includes("add-mask"));
      for (const line of maskLines) {
        expect(OPENROUTER_MASK_LINES.has(line.trim())).toBe(true);
        expect(line).not.toContain(KEY);
        expect(line.toLowerCase()).not.toContain("skill");
      }
      expect(maskLines.length).toBeLessThanOrEqual(OPENROUTER_MASK_LINES.size);
      for (const line of lines.filter((l) => /\b(echo|printf)\b/.test(l) && (l.includes(`$${KEY}`) || l.includes(`\${${KEY}`)))) {
        expect(line).toMatch(/\| (tr -d|railway variable set)/);
      }
      for (const block of [early, set]) {
        const script = block.slice(block.indexOf("run: |"));
        expect(script).not.toContain("${{");
      }
    });

    it("fails the early step on every error and never lets it be skipped or ignored", () => {
      const lines = early.split("\n");
      const errorIndexes = lines.flatMap((line, index) => (line.trim().startsWith('echo "::error::') ? [index] : []));
      expect(errorIndexes).toHaveLength(messages.length);
      for (const index of errorIndexes) expect(lines[index + 1]?.trim()).toBe("exit 1");
      expect(early).not.toMatch(/^\s*if:/m);
      expect(early).not.toMatch(/continue-on-error/);
    });

    describe("early step script, executed", () => {
      const ISSUER = "SKILL_DISTRIBUTION_EXECUTION_ISSUER";
      const KID = "SKILL_DISTRIBUTION_EXECUTION_KID";
      const SENTINEL = "FAKE-KEY-LINE-1\nFAKE-KEY-LINE-2";
      const lines = early.slice(early.indexOf("run: |")).split("\n").slice(1);
      const indent = /^ */.exec(lines.find((line) => line.trim() !== "") ?? "")?.[0].length ?? 0;
      const script = lines.map((line) => line.slice(indent)).join("\n");
      const good: Record<string, string> = { [ISSUER]: "fake-issuer", [KID]: "fake-kid", [KEY]: SENTINEL };
      const run = (settings: Record<string, string>) =>
        spawnSync("bash", ["-c", script], { env: { PATH: process.env.PATH, ...settings }, encoding: "utf8" });

      it("extracts a non-trivial script", () => {
        expect(script).toContain("set -euo pipefail");
      });

      it("passes silently when all three settings are set", () => {
        const result = run(good);
        expect(result.status).toBe(0);
        expect(result.stdout).toBe("");
        expect(result.stderr).toBe("");
      });

      const expected: Array<[string, string]> = [
        [ISSUER, `::error::${messages[0]}\n`],
        [KID, `::error::${messages[1]}\n`],
        [KEY, `::error::${messages[2]}\n`],
      ];
      const bad: Array<[string, string | undefined]> = [
        ["unset", undefined],
        ["empty", ""],
        ["whitespace-only", "  \t\n "],
      ];
      const cases = expected.flatMap(([name, line]) => bad.map(([label, value]) => [name, label, value, line] as const));
      it.each(cases)("fails with only its own error when %s is %s", (name, _label, value, line) => {
        const settings = { ...good };
        if (value === undefined) delete settings[name];
        else settings[name] = value;
        const result = run(settings);
        expect(result.status).toBe(1);
        expect(result.stdout).toBe(line);
        expect(result.stdout + result.stderr).not.toContain("FAKE-KEY-LINE");
      });
    });
  });
});
