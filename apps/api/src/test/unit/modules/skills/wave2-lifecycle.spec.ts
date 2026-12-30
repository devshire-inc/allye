import {
  calculateSkillDigest,
  compareSemVer,
  SkillLifecycleRepository,
} from "../../../../modules/skills/infrastructure/skill-lifecycle.repository.js";
import { SkillLifecycleStatus } from "../../../../modules/skills/dto/lifecycle.dto.js";
import {
  buildCanonicalSkillManifest,
  createLegacyCanonicalSkillPackage,
} from "../../../../modules/skills/canonical-skill/canonical-skill.contract.js";

type Revision = {
  id: string;
  skill_id: string;
  status: SkillLifecycleStatus;
  content: string;
  content_digest: string;
  version: string;
  name: string;
  description: string | null;
  category: string;
  supported_agents: string[];
  created_by: string;
  [key: string]: unknown;
};

type TransactionState = {
  skill: Record<string, unknown> & { id: string; approved_revision_id: string | null };
  revisions: Revision[];
  integrities: Array<Record<string, unknown>>;
  audits: Array<Record<string, unknown>>;
};

type TransactionOptions = {
  pointerConflict?: boolean;
  auditFailure?: Error;
  omitAuditWriter?: boolean;
};

const clone = <Value>(value: Value): Value => structuredClone(value);

const draft = (overrides: Partial<Revision> = {}): Revision => {
  const content = overrides.content ?? "# draft";
  return {
    id: "draft-1",
    skill_id: "skill-1",
    status: SkillLifecycleStatus.DRAFT,
    content,
    content_digest: calculateSkillDigest(content),
    version: "1.0.1",
    name: "Draft skill",
    description: "Draft description",
    category: "other",
    supported_agents: ["codex"],
    created_by: "author-1",
    ...overrides,
  };
};

const approved = (overrides: Partial<Revision> = {}): Revision => {
  const content = overrides.content ?? "# approved";
  return {
    id: "approved-1",
    skill_id: "skill-1",
    status: SkillLifecycleStatus.APPROVED,
    content,
    content_digest: calculateSkillDigest(content),
    version: "1.0.0",
    name: "Approved skill",
    description: "Approved description",
    category: "other",
    supported_agents: ["claude"],
    created_by: "author-0",
    ...overrides,
  };
};

/**
 * A transaction double that commits only a fulfilled callback. It lets repository
 * tests prove rollback-visible behavior without running inspection-only SQL or a DB.
 */
const transactionState = (initial: TransactionState, options: TransactionOptions = {}) => {
  const state = clone(initial);
  const restore = (snapshot: TransactionState) => {
    state.skill = clone(snapshot.skill);
    state.revisions = clone(snapshot.revisions);
    state.integrities = clone(snapshot.integrities);
    state.audits = clone(snapshot.audits);
  };
  const currentRevision = () => state.revisions.find((revision) => revision.id === state.skill.approved_revision_id) ?? null;
  const tx: Record<string, unknown> = {
    $queryRaw: jest.fn().mockResolvedValue(undefined),
    skill: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
        if (where.id !== state.skill.id) return null;
        return { ...clone(state.skill), approved_revision: clone(currentRevision()) };
      }),
      updateMany: jest.fn(async ({ where, data }: {
        where: { id: string; approved_revision_id: string | null };
        data: Record<string, unknown>;
      }) => {
        if (
          options.pointerConflict ||
          where.id !== state.skill.id ||
          where.approved_revision_id !== state.skill.approved_revision_id
        ) {
          return { count: 0 };
        }
        Object.assign(state.skill, clone(data));
        return { count: 1 };
      }),
    },
    skillRevisionArtifact: {
      findUnique: jest.fn(async ({ where }: { where: { revision_id: string } }) => {
        const revision = state.revisions.find((candidate) => candidate.id === where.revision_id);
        if (!revision) return null;
        const canonicalPackage = createLegacyCanonicalSkillPackage(
          revision.name,
          revision.description,
          revision.content,
        );
        return {
          package_digest: buildCanonicalSkillManifest(canonicalPackage.files).sha256,
          validation_result: { valid: true },
          files: canonicalPackage.files.map((file) => ({
            path: file.path,
            content: Buffer.from(file.bytes),
            kind: file.kind ?? "file",
          })),
        };
      }),
    },
    skillRevisionIntegrity: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const integrity = clone(data);
        state.integrities.push(integrity);
        return integrity;
      }),
    },
    skillRevision: {
      findFirst: jest.fn(async ({ where }: { where: { id?: string; skill_id?: string } }) => {
        const revision = state.revisions.find((candidate) =>
          (where.id === undefined || candidate.id === where.id) &&
          (where.skill_id === undefined || candidate.skill_id === where.skill_id),
        );
        return revision ? clone(revision) : null;
      }),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const revision = state.revisions.find((candidate) => candidate.id === where.id);
        if (!revision) throw new Error("Revision not found");
        Object.assign(revision, clone(data));
        return clone(revision);
      }),
    },
  };
  if (!options.omitAuditWriter) {
    tx.auditLog = {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (options.auditFailure) throw options.auditFailure;
        const audit = clone(data);
        state.audits.push(audit);
        return { id: `audit-${state.audits.length}`, ...audit };
      }),
    };
  }
  return {
    state,
    prisma: {
      $transaction: async <Value>(callback: (client: typeof tx) => Promise<Value>): Promise<Value> => {
        const snapshot = clone(state);
        try {
          return await callback(tx);
        } catch (error) {
          restore(snapshot);
          throw error;
        }
      },
    },
    tx,
  };
};

const publishState = (): TransactionState => ({
  skill: {
    id: "skill-1",
    approved_revision_id: "approved-1",
    name: "Approved skill",
    description: "Approved description",
    content: "# approved",
    version: "1.0.0",
    category: "other",
    supported_agents: ["claude"],
  },
  revisions: [approved(), draft()],
  integrities: [],
  audits: [],
});

describe("TEMA-2240 revision lifecycle repository contract", () => {
  it("orders full SemVer precedence including prerelease, build and hyphenated identifiers", () => {
    expect(compareSemVer("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
    expect(compareSemVer("1.0.0-alpha.2", "1.0.0-alpha.10")).toBeLessThan(0);
    expect(compareSemVer("1.0.0-alpha-beta", "1.0.0-alpha")).toBeGreaterThan(0);
    expect(compareSemVer("1.0.0+build.1", "1.0.0+build.2")).toBe(0);
  });

  it("publishes one draft atomically with canonical identity, author, history, and guarded pointer projection", async () => {
    const { prisma, state, tx } = transactionState(publishState());
    const result = await new SkillLifecycleRepository(prisma as any).publishRevision(
      "skill-1", "draft-1", "manager-1", { version: "2.0.0", changelog: "Major release" },
    );

    expect(result).toEqual(expect.objectContaining({
      id: "draft-1",
      release_id: "draft-1",
      revision_id: "draft-1",
      author_id: "author-1",
      lifecycle_status: SkillLifecycleStatus.APPROVED,
      status: SkillLifecycleStatus.APPROVED,
      version: "2.0.0",
      changelog: "Major release",
      reviewer_id: "manager-1",
    }));
    expect(result.reviewed_at).toBeTruthy();
    expect(state.revisions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "approved-1", status: SkillLifecycleStatus.APPROVED, version: "1.0.0" }),
      expect.objectContaining({ id: "draft-1", status: SkillLifecycleStatus.APPROVED, version: "2.0.0", changelog: "Major release" }),
    ]));
    expect(state.skill).toMatchObject({
      approved_revision_id: "draft-1",
      name: "Draft skill",
      description: "Draft description",
      content: "# draft",
      version: "2.0.0",
      category: "other",
      supported_agents: ["codex"],
    });
    expect((tx.skill as { updateMany: jest.Mock }).updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "skill-1", approved_revision_id: "approved-1" },
    }));
    expect(state.integrities).toEqual([expect.objectContaining({
      revision_id: "draft-1",
      digest_algorithm: "sha256",
      canonical_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    })]);
  });

  it.each([
    ["blank changelog", { version: "2.0.0", changelog: "  " }, "changelog"],
    ["invalid SemVer", { version: "2.0", changelog: "Release" }, "canonical SemVer"],
    ["equal version", { version: "1.0.0", changelog: "Release" }, "greater"],
    ["lower version", { version: "0.9.9", changelog: "Release" }, "greater"],
    ["prerelease below stable", { version: "1.0.0-rc.1", changelog: "Release" }, "greater"],
  ])("rejects %s without mutating history, pointer, projection, or audit", async (_label, input, message) => {
    const { prisma, state } = transactionState(publishState());
    const before = clone(state);

    await expect(new SkillLifecycleRepository(prisma as any).publishRevision("skill-1", "draft-1", "manager-1", input))
      .rejects.toThrow(message);
    expect(state).toEqual(before);
  });

  it.each([
    ["a stale revision ID", "missing-1", draft(), "Revision not found"],
    ["a non-draft revision", "approved-1", approved(), "Only draft revisions can be published"],
    ["a tampered draft digest", "draft-1", draft({ content_digest: "0".repeat(64) }), "content digest"],
  ])("rejects %s without mutation", async (_label, revisionId, revision, message) => {
    const initial = publishState();
    initial.revisions = [approved(), revision];
    const { prisma, state } = transactionState(initial);
    const before = clone(state);

    await expect(new SkillLifecycleRepository(prisma as any).publishRevision(
      "skill-1", revisionId, "manager-1", { version: "2.0.0", changelog: "Release" },
    )).rejects.toThrow(message);
    expect(state).toEqual(before);
  });

  it("rolls back a draft approval when the guarded official pointer conflicts", async () => {
    const { prisma, state } = transactionState(publishState(), { pointerConflict: true });
    const before = clone(state);

    await expect(new SkillLifecycleRepository(prisma as any).publishRevision(
      "skill-1", "draft-1", "manager-1", { version: "2.0.0", changelog: "Release" },
    )).rejects.toThrow("changed concurrently");
    expect(state).toEqual(before);
  });

  it("writes exact durable deprecation audit metadata without changing the official pointer", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-09-01T12:00:00.000Z"));
    try {
      const initial = publishState();
      initial.revisions = [approved()];
      const { prisma, state } = transactionState(initial);

      const result = await new SkillLifecycleRepository(prisma as any).transitionRevisionLifecycle(
        "skill-1", "approved-1", "manager-1", SkillLifecycleStatus.DEPRECATED, "Superseded",
      );

      expect(result).toMatchObject({
        id: "approved-1",
        status: SkillLifecycleStatus.DEPRECATED,
        deprecated_by: "manager-1",
        deprecation_reason: "Superseded",
        deprecated_at: new Date("2026-09-01T12:00:00.000Z"),
      });
      expect(state.skill.approved_revision_id).toBe("approved-1");
      expect(state.audits).toEqual([{
        action: "SKILL_REVISION_DEPRECATED",
        entity: "skill_revision",
        entity_id: "approved-1",
        resource: "skills/skill-1/revisions/approved-1",
        user_id: "manager-1",
        metadata: JSON.stringify({
          skill_id: "skill-1",
          revision_id: "approved-1",
          state: SkillLifecycleStatus.DEPRECATED,
          actor_id: "manager-1",
          reason: "Superseded",
          timestamp: "2026-09-01T12:00:00.000Z",
        }),
      }]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("permits direct approved-to-revoked and chained deprecated-to-revoked, then rejects terminal reuse without mutation", async () => {
    const directInitial = publishState();
    directInitial.revisions = [approved()];
    const direct = transactionState(directInitial);
    await new SkillLifecycleRepository(direct.prisma as any).transitionRevisionLifecycle(
      "skill-1", "approved-1", "manager-1", SkillLifecycleStatus.REVOKED, "Compromised",
    );
    expect(direct.state.revisions[0]).toMatchObject({
      status: SkillLifecycleStatus.REVOKED,
      revoked_by: "manager-1",
      revocation_reason: "Compromised",
    });
    const directAudit = direct.state.audits[0];
    expect(directAudit).toMatchObject({
      action: "SKILL_REVISION_REVOKED",
      entity: "skill_revision",
      entity_id: "approved-1",
      resource: "skills/skill-1/revisions/approved-1",
      user_id: "manager-1",
    });
    expect(JSON.parse(String(directAudit.metadata))).toEqual({
      skill_id: "skill-1",
      revision_id: "approved-1",
      state: SkillLifecycleStatus.REVOKED,
      actor_id: "manager-1",
      reason: "Compromised",
      timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });

    const chainedInitial = publishState();
    chainedInitial.revisions = [approved({ status: SkillLifecycleStatus.DEPRECATED, deprecation_reason: "Superseded" })];
    const chained = transactionState(chainedInitial);
    const repository = new SkillLifecycleRepository(chained.prisma as any);
    await repository.transitionRevisionLifecycle(
      "skill-1", "approved-1", "manager-1", SkillLifecycleStatus.REVOKED, "Compromised",
    );
    const beforeTerminalAttempt = clone(chained.state);
    await expect(repository.transitionRevisionLifecycle(
      "skill-1", "approved-1", "manager-1", SkillLifecycleStatus.REVOKED, "Again",
    )).rejects.toThrow("current approved");
    expect(chained.state).toEqual(beforeTerminalAttempt);
  });

  it("rejects a non-current revision lifecycle transition without mutation", async () => {
    const initial = publishState();
    initial.revisions = [approved(), approved({ id: "old-1", version: "0.9.0" })];
    const { prisma, state } = transactionState(initial);
    const before = clone(state);

    await expect(new SkillLifecycleRepository(prisma as any).transitionRevisionLifecycle(
      "skill-1", "old-1", "manager-1", SkillLifecycleStatus.DEPRECATED, "Superseded",
    )).rejects.toThrow("current approved");
    expect(state).toEqual(before);
  });

  it("rejects a missing audit writer before lifecycle mutation", async () => {
    const initial = publishState();
    initial.revisions = [approved()];
    const { prisma, state } = transactionState(initial, { omitAuditWriter: true });
    const before = clone(state);

    await expect(new SkillLifecycleRepository(prisma as any).transitionRevisionLifecycle(
      "skill-1", "approved-1", "manager-1", SkillLifecycleStatus.DEPRECATED, "Superseded",
    )).rejects.toThrow("audit writer is required");
    expect(state).toEqual(before);
  });

  it("rolls back revision, pointer, projection, and audit state when audit creation fails", async () => {
    const initial = publishState();
    initial.revisions = [approved()];
    const { prisma, state } = transactionState(initial, { auditFailure: new Error("audit insert failed") });
    const before = clone(state);

    await expect(new SkillLifecycleRepository(prisma as any).transitionRevisionLifecycle(
      "skill-1", "approved-1", "manager-1", SkillLifecycleStatus.DEPRECATED, "Superseded",
    )).rejects.toThrow("audit insert failed");
    expect(state).toEqual(before);
  });
});
