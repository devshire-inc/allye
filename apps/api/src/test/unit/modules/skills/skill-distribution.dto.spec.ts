import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { CompleteDistributionDto, DistributionRequestDto, DistributionUpdateRequestDto, FailDistributionDto, RollbackRequestDto } from "../../../../modules/skills/dto/skill-distribution.dto.js";

describe("DistributionRequestDto", () => {
  it("allows an initial operation without inventing base runtime evidence", async () => {
    const dto = plainToInstance(DistributionRequestDto, {
      skillId: "skill-1",
      releaseId: "release-2",
      runtime: "codex",
      runtimeVersion: "1.0.0",
      allowExperimental: false,
      target: "workspace:/repo",
      idempotencyKey: "initial-1",
    });

    await expect(validate(dto)).resolves.toHaveLength(0);
  });
});

describe("DistributionUpdateRequestDto", () => {
  const valid = {
    skillId: "skill-1",
    releaseId: "release-2",
    runtime: "codex",
    runtimeVersion: "1.0.0",
    allowExperimental: false,
    target: "workspace:/repo",
    baseReleaseId: "release-1",
    observedHash: "a".repeat(64),
    idempotencyKey: "update-1",
  };

  it("requires an exact runtime version and explicit experimental policy acknowledgement", async () => {
    const missingVersion = await validate(plainToInstance(DistributionUpdateRequestDto, {
      ...valid,
      runtimeVersion: undefined,
    }));
    const missingExperimentalPolicy = await validate(plainToInstance(DistributionUpdateRequestDto, {
      ...valid,
      allowExperimental: undefined,
    }));

    expect(missingVersion.map((error) => error.property)).toContain("runtimeVersion");
    expect(missingExperimentalPolicy.map((error) => error.property)).toContain("allowExperimental");
  });

  it("accepts only declared runtime contract formats and capability arrays", async () => {
    await expect(validate(plainToInstance(DistributionUpdateRequestDto, {
      ...valid,
      requiredCapabilities: ["instructions"],
      inputFormat: "canonical-skill-package",
      outputFormat: "workspace-files",
    }))).resolves.toHaveLength(0);
    await expect(validate(plainToInstance(DistributionUpdateRequestDto, {
      ...valid,
      inputFormat: "shell-script",
    }))).resolves.not.toHaveLength(0);
  });
});

describe("CompleteDistributionDto", () => {
  it("requires adapter-observed hash, runtime version, and verification timestamp", async () => {
    const dto = plainToInstance(CompleteDistributionDto, {
      observedHash: "b".repeat(64),
    });

    const errors = await validate(dto);

    expect(errors.map((error) => error.property)).toEqual(expect.arrayContaining(["runtimeVersion", "verifiedAt"]));
  });
});

describe("CompleteDistributionDto installKind", () => {
  const valid = { observedHash: "b".repeat(64), runtimeVersion: "1.1.0", verifiedAt: "2026-08-18T12:01:00.000Z" };

  it.each(["directory", "pi-package"])("accepts installKind %s", async (installKind) => {
    await expect(validate(plainToInstance(CompleteDistributionDto, { ...valid, installKind }))).resolves.toHaveLength(0);
  });

  it("keeps installKind optional", async () => {
    await expect(validate(plainToInstance(CompleteDistributionDto, valid))).resolves.toHaveLength(0);
  });

  it.each(["tarball", "", "Directory", 1])("rejects installKind %p", async (installKind) => {
    const errors = await validate(plainToInstance(CompleteDistributionDto, { ...valid, installKind }));

    expect(errors.map((error) => error.property)).toEqual(["installKind"]);
  });
});

describe("FailDistributionDto", () => {
  it.each([
    { code: "   ", diagnostic: "runtime rejected content" },
    { code: "RUNTIME_WRITE_FAILED", diagnostic: " \t\n " },
  ])("rejects whitespace-only failure audit fields", async (input) => {
    const dto = plainToInstance(FailDistributionDto, input);

    const errors = await validate(dto);

    expect(errors).not.toHaveLength(0);
  });

  it("normalizes accepted failure audit fields at the DTO boundary", async () => {
    const dto = plainToInstance(FailDistributionDto, {
      code: " RUNTIME_WRITE_FAILED ",
      diagnostic: " runtime rejected content ",
    });

    const errors = await validate(dto);

    expect(errors).toHaveLength(0);
    expect(dto).toEqual(expect.objectContaining({
      code: "RUNTIME_WRITE_FAILED",
      diagnostic: "runtime rejected content",
    }));
  });
});

describe("RollbackRequestDto", () => {
  const valid = {
    skillId: "skill-1",
    targetReleaseId: "release-1",
    runtime: "codex",
    runtimeVersion: "1.0.0",
    requiredCapabilities: ["instructions"],
    inputFormat: "canonical-skill-package",
    outputFormat: "workspace-files",
    allowExperimental: false,
    target: "workspace:/repo",
    observedHash: "a".repeat(64),
    idempotencyKey: "rollback-1",
    reason: " Known-good release ",
  };

  it("requires an explicit target release, runtime evidence, and idempotency key", async () => {
    const dto = plainToInstance(RollbackRequestDto, {
      ...valid,
      targetReleaseId: "",
      observedHash: null,
      idempotencyKey: "",
    });

    await expect(validate(dto)).resolves.not.toHaveLength(0);
  });

  it("requires the same exact runtime compatibility contract as an update", async () => {
    const missingVersion = await validate(plainToInstance(RollbackRequestDto, {
      ...valid,
      runtimeVersion: undefined,
    }));
    const missingExperimentalPolicy = await validate(plainToInstance(RollbackRequestDto, {
      ...valid,
      allowExperimental: undefined,
    }));
    const invalidFormat = await validate(plainToInstance(RollbackRequestDto, {
      ...valid,
      inputFormat: "shell-script",
    }));

    expect(missingVersion.map((error) => error.property)).toContain("runtimeVersion");
    expect(missingExperimentalPolicy.map((error) => error.property)).toContain("allowExperimental");
    expect(invalidFormat.map((error) => error.property)).toContain("inputFormat");
  });

  it("normalizes a non-empty optional rollback reason", async () => {
    const dto = plainToInstance(RollbackRequestDto, valid);

    await expect(validate(dto)).resolves.toHaveLength(0);
    expect(dto.reason).toBe("Known-good release");
  });
});

describe("DistributionRequestDto reinstall (D-05)", () => {
  const strict = { whitelist: true, forbidNonWhitelisted: true };
  const valid = {
    skillId: "skill-1",
    releaseId: "release-2",
    runtime: "codex",
    runtimeVersion: "1.1.0",
    allowExperimental: false,
    target: "codex:dir:0123456789abcdef",
    idempotencyKey: "reinstall-1",
  };
  const messages = async (cls: new () => object, body: Record<string, unknown>) => {
    const errors = await validate(plainToInstance(cls, body), strict);
    const flat = (list: typeof errors): string[] => list.flatMap((error) => [
      error.property,
      ...Object.values(error.constraints ?? {}),
      ...flat(error.children ?? []),
    ]);
    return flat(errors).join(" | ");
  };

  it("accepts a missing reinstall without a hash", async () => {
    await expect(messages(DistributionRequestDto, { ...valid, reinstall: { observedLocalState: "missing" } })).resolves.toBe("");
  });

  it("accepts a modified reinstall with a 64 lowercase hex hash", async () => {
    await expect(messages(DistributionRequestDto, { ...valid, reinstall: { observedLocalState: "modified", observedLocalHash: "a".repeat(64) } })).resolves.toBe("");
  });

  it.each([
    ["modified without a hash", { observedLocalState: "modified" }],
    ["missing with a hash", { observedLocalState: "missing", observedLocalHash: "a".repeat(64) }],
    ["an uppercase hash", { observedLocalState: "modified", observedLocalHash: "A".repeat(64) }],
    ["a short hash", { observedLocalState: "modified", observedLocalHash: "a".repeat(63) }],
    ["a non-hex hash", { observedLocalState: "modified", observedLocalHash: "z".repeat(64) }],
    ["an unknown state", { observedLocalState: "deleted" }],
    ["no state", {}],
  ])("rejects %s naming the field", async (_name, reinstall) => {
    const text = await messages(DistributionRequestDto, { ...valid, reinstall });
    expect(text).toMatch(/observedLocalHash|observedLocalState/);
  });

  it("rejects reinstall combined with baseReleaseId or observedHash, naming reinstall", async () => {
    const withBase = await messages(DistributionRequestDto, { ...valid, reinstall: { observedLocalState: "missing" }, baseReleaseId: "release-1" });
    const withHash = await messages(DistributionRequestDto, { ...valid, reinstall: { observedLocalState: "missing" }, observedHash: "a".repeat(64) });

    expect(withBase).toContain("reinstall cannot be combined with baseReleaseId or observedHash");
    expect(withHash).toContain("reinstall cannot be combined with baseReleaseId or observedHash");
  });

  it("does not accept reinstall on the update DTO: the whitelist names reinstall", async () => {
    const text = await messages(DistributionUpdateRequestDto, {
      ...valid,
      baseReleaseId: "release-1",
      observedHash: "a".repeat(64),
      reinstall: { observedLocalState: "missing" },
    });
    expect(text).toContain("property reinstall should not exist");
  });
});

describe("RollbackRequestDto ledger owner (D-33)", () => {
  const strict = { whitelist: true, forbidNonWhitelisted: true };
  const valid = {
    skillId: "skill-1",
    targetReleaseId: "release-1",
    runtime: "codex",
    runtimeVersion: "1.1.0",
    allowExperimental: false,
    target: "workspace:/repo",
    observedHash: "a".repeat(64),
    idempotencyKey: "rollback-1",
    reason: "restore",
  };
  const uuid = "3f0d5c2e-8a41-4c3b-9d77-0b1a2c3d4e5f";

  it("accepts optional requestedBy and distributionId uuids", async () => {
    await expect(validate(plainToInstance(RollbackRequestDto, { ...valid, requestedBy: uuid }), strict)).resolves.toHaveLength(0);
    await expect(validate(plainToInstance(RollbackRequestDto, { ...valid, distributionId: uuid }), strict)).resolves.toHaveLength(0);
  });

  it.each(["requestedBy", "distributionId"])("rejects a non-uuid %s naming the field", async (field) => {
    const errors = await validate(plainToInstance(RollbackRequestDto, { ...valid, [field]: "member-1" }), strict);
    expect(errors.map((error) => error.property)).toContain(field);
  });
});
