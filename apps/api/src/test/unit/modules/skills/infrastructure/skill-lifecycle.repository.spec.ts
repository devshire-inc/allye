import { PrismaService } from "../../../../../database/prisma.service.js";
import {
  calculateSkillDigest,
  SkillLifecycleRepository,
} from "../../../../../modules/skills/infrastructure/skill-lifecycle.repository.js";
import { buildCanonicalSkillManifest } from "../../../../../modules/skills/canonical-skill/canonical-skill.contract.js";

const txFor = <T extends object>(tx: T): PrismaService => {
  const transaction = tx as T & {
    skillRevision?: { create?: jest.Mock };
    skillRevisionIntegrity?: { create?: jest.Mock };
  };
  const artifacts = new Map<string, Record<string, unknown>>();
  const artifactDelegate = {
    create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
      artifacts.set(data.revision_id as string, {
        ...data,
        validation_result: data.validation_result,
        files: ((data.files as { create: unknown[] }).create ?? []),
      });
      return data;
    }),
    findUnique: jest.fn(async ({ where }: { where: { revision_id: string } }) => {
      const stored = artifacts.get(where.revision_id);
      if (stored) return stored;
      const revisionDelegate = transaction.skillRevision as { findFirst?: jest.Mock; findUnique?: jest.Mock } | undefined;
      const revisionCall = revisionDelegate?.findFirst?.mock.results.at(-1)?.value
        ?? revisionDelegate?.findUnique?.mock.results.at(-1)?.value;
      const revision = await revisionCall;
      if (!revision || revision.id !== where.revision_id || typeof revision.content !== "string") return null;
      const files = [{ path: "SKILL.md", content: Buffer.from(revision.content), kind: "file" }];
      return {
        revision_id: revision.id,
        validation_result: { valid: true },
        package_digest: buildCanonicalSkillManifest([{ path: "SKILL.md", bytes: revision.content }]).sha256,
        files,
      };
    }),
  };
  if (transaction.skillRevision?.create) {
    const original = transaction.skillRevision.create.getMockImplementation();
    transaction.skillRevision.create.mockImplementation(async (args: { data: Record<string, unknown> }) => {
      const result = original ? await original(args) : {};
      return { ...result, ...args.data, id: (result as { id?: string }).id ?? "created-revision" };
    });
  }
  const integrityDelegate = transaction.skillRevisionIntegrity ?? {
    create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => data),
  };
  const client = {
    ...transaction,
    skillRevisionArtifact: artifactDelegate,
    skillRevisionIntegrity: integrityDelegate,
  };
  return {
    $transaction: jest.fn(async (callback: (value: typeof client) => Promise<unknown>) => callback(client)),
    skillRevisionArtifact: artifactDelegate,
  } as unknown as PrismaService;
};

describe("SkillLifecycleRepository", () => {
  it("aborts the enclosing transaction when canonical artifact insertion fails", async () => {
    let committed = false;
    const tx = {
      skillRevision: { create: jest.fn().mockResolvedValue({ id: "rev-1" }) },
      skillRevisionArtifact: { create: jest.fn().mockRejectedValue(new Error("artifact insert failed")) },
    };
    const prisma = {
      $transaction: jest.fn(async (callback: (client: typeof tx) => Promise<unknown>) => {
        await callback(tx);
        committed = true;
      }),
    } as unknown as PrismaService;
    const repository = new SkillLifecycleRepository(prisma);

    await expect((prisma as unknown as { $transaction: (callback: (client: typeof tx) => Promise<unknown>) => Promise<unknown> }).$transaction(
      (client) => repository.createInitialRevision(client as never, {
        id: "skill-1", name: "Safe", description: "desc", content: "# body", category: "other", version: "1.0.0", supported_agents: [],
      }, "author"),
    )).rejects.toThrow("artifact insert failed");
    expect(tx.skillRevision.create).toHaveBeenCalledTimes(1);
    expect(tx.skillRevisionArtifact.create).toHaveBeenCalledTimes(1);
    expect(committed).toBe(false);
  });
  it("approves a revision by moving the skill pointer without deleting history", async () => {
    const revision = {
      id: "rev-2",
      skill_id: "skill-1",
      status: "in_review",
      name: "Skill v2",
      description: "v2",
      content: "v2",
      category: "other",
      version: "1.0.0",
      supported_agents: [],
      source_repo: null,
      source_path: null,
      source_commit: null,
      source_url: null,
      imported_at: null,
      skill: { approved_revision_id: "rev-1", approved_revision: { version: "1.0.0" } },
    };
    const tx = {
      skillRevision: {
        findUnique: jest.fn().mockResolvedValue(revision),
        update: jest.fn().mockResolvedValue({ ...revision, status: "approved", version: "1.0.1" }),
      },
      skill: { update: jest.fn().mockResolvedValue({ id: "skill-1", approved_revision_id: "rev-2" }) },
      skillSubmission: {
        findFirst: jest.fn().mockResolvedValue({ id: "submission-1", comment: "initial" }),
        update: jest.fn().mockResolvedValue({ id: "submission-1", status: "approved" }),
      },
      skillRevisionIntegrity: { create: jest.fn().mockResolvedValue({ revision_id: "rev-2" }) },
    };
    const repository = new SkillLifecycleRepository(txFor(tx));

    const result = await repository.reviewRevision("rev-2", "reviewer-1", "approve");

    expect(result.approved_revision_id).toBe("rev-2");
    expect(tx.skillRevision.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "rev-2" },
      data: expect.objectContaining({ status: "approved", version: "1.0.1" }),
    }));
    expect(tx.skill.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "skill-1" },
      data: expect.objectContaining({ approved_revision_id: "rev-2" }),
    }));
    expect(tx.skillRevisionIntegrity.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ revision_id: "rev-2", digest_algorithm: "sha256" }),
    }));
    expect(tx.skillSubmission.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "submission-1" },
      data: expect.objectContaining({
        status: "approved",
        decided_by: "reviewer-1",
        decided_at: expect.any(Date),
        version: "1.0.1",
      }),
    }));
  });

  it("rejects noncanonical versions before either approval route mutates a snapshot", async () => {
    const revision = {
      id: "rev-2", skill_id: "skill-1", status: "in_review", name: "Skill", description: null,
      content: "# body", category: "other", version: "1.0.1", supported_agents: [],
      skill: { approved_revision_id: "rev-1", version: "1.0.0", approved_revision: { version: "1.0.0" } },
    };
    const pending = { id: "submission-1", skill_id: "skill-1", revision_id: "rev-2", status: "pending", revision, skill: revision.skill };
    const tx = {
      skillRevision: { findUnique: jest.fn().mockResolvedValue(revision), update: jest.fn(), updateMany: jest.fn() },
      skillSubmission: { findFirst: jest.fn().mockResolvedValue({ id: "submission-1" }), findUnique: jest.fn().mockResolvedValue(pending), update: jest.fn(), updateMany: jest.fn() },
      skill: { update: jest.fn() },
    };
    const repository = new SkillLifecycleRepository(txFor(tx));

    await expect(repository.reviewRevision("rev-2", "reviewer-1", "approve", undefined, "1.2"))
      .rejects.toThrow("canonical SemVer");
    await expect(repository.decideSubmission("submission-1", "reviewer-1", { decision: "approve", comment: "Approved", version: "1.2.3-01" }))
      .rejects.toThrow("canonical SemVer");
    expect(tx.skillRevision.update).not.toHaveBeenCalled();
    expect(tx.skillRevision.updateMany).not.toHaveBeenCalled();
    expect(tx.skill.update).not.toHaveBeenCalled();
  });

  it("rejects a pending submission with decision metadata in the same transaction", async () => {
    const revision = {
      id: "rev-2", skill_id: "skill-1", status: "in_review", name: "Skill v2",
      description: "v2", content: "v2", category: "other", version: "1.0",
      supported_agents: [], skill: { approved_revision_id: null, approved_revision: null, version: "1.0" },
    };
    const tx = {
      skillRevision: {
        findUnique: jest.fn().mockResolvedValue(revision),
        update: jest.fn().mockResolvedValue({ ...revision, status: "rejected" }),
      },
      skill: { update: jest.fn() },
      skillSubmission: {
        findFirst: jest.fn().mockResolvedValue({ id: "submission-1", comment: "initial" }),
        update: jest.fn().mockResolvedValue({ id: "submission-1", status: "rejected" }),
      },
    };
    const repository = new SkillLifecycleRepository(txFor(tx));

    await repository.reviewRevision("rev-2", "reviewer-1", "reject", "Needs a safer example");

    expect(tx.skillSubmission.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "submission-1" },
      data: expect.objectContaining({
        status: "rejected",
        decided_by: "reviewer-1",
        decided_at: expect.any(Date),
        decision_comment: "Needs a safer example",
        comment: "Needs a safer example",
      }),
    }));
    expect(tx.skill.update).not.toHaveBeenCalled();
  });

  it("allows a new draft submission after the rejected pending row is closed", async () => {
    const rejected = {
      id: "rev-2", skill_id: "skill-1", status: "in_review", name: "Skill",
      description: null, content: "# body", category: "other", version: "1.0",
      supported_agents: [], skill: { approved_revision_id: null, approved_revision: null, version: "1.0" },
    };
    const draft = {
      id: "rev-3", skill_id: "skill-1", status: "draft", name: "Skill",
      description: null, content: "# body v2", version: "1.0",
      content_digest: calculateDigest("# body v2"), created_by: "author-1",
      skill: { scope: "team", tenant_id: "tenant-1", team_id: "team-1" },
    };
    const tx = {
      skillRevision: {
        findUnique: jest.fn().mockResolvedValue(rejected),
        findFirst: jest.fn().mockResolvedValue(draft),
        update: jest.fn().mockResolvedValue({ ...rejected, status: "rejected" }),
      },
      skill: { update: jest.fn() },
      skillSubmission: {
        findFirst: jest.fn()
          .mockResolvedValueOnce({ id: "submission-1", comment: "initial" })
          .mockResolvedValueOnce(null),
        update: jest.fn().mockResolvedValue({ id: "submission-1", status: "rejected" }),
        create: jest.fn().mockResolvedValue({
          id: "submission-2", skill_id: "skill-1", revision_id: "rev-3", submitter_id: "submitter-1",
          owner_id: "team-1", tenant_id: "tenant-1", team_id: "team-1", scope: "team",
          status: "pending", name: "Skill", description: null, content: "# body v2", version: "1.0",
          content_digest: draft.content_digest, comment: null, decision_comment: null,
          submitted_at: new Date(), decided_at: null, decided_by: null,
        }),
      },
    };
    const repository = new SkillLifecycleRepository(txFor(tx));

    await repository.reviewRevision("rev-2", "reviewer-1", "reject", "Needs changes");
    await expect(repository.createSubmission("skill-1", "rev-3", "submitter-1", {
      ownerId: "team-1", tenantId: "tenant-1", teamId: "team-1", scope: "team",
    })).resolves.toEqual(expect.objectContaining({ submission_id: "submission-2", status: "pending" }));
    expect(tx.skillSubmission.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "rejected", decided_by: "reviewer-1" }),
    }));
    expect(tx.skillSubmission.create).toHaveBeenCalled();
  });

  it("serializes create, reopen, and update-draft allocation with an advisory lock before the allocation read", async () => {
    const base = { id: "rev-1", revision_number: 1, name: "Skill", description: null, content: "# body", category: "other", version: "1.0.0", supported_agents: [], origin_kind: "manual", source_repo: null, source_path: null, source_branch: null, source_commit: null, source_url: null, imported_at: null };
    const events: string[] = [];
    const rawCalls: unknown[][] = [];
    const locked = <T extends object>(tx: T) => ({
      ...tx,
      $queryRaw: jest.fn(async (_query: TemplateStringsArray, ...values: unknown[]) => {
        rawCalls.push(values);
        events.push("lock");
        return [{ locked: true }];
      }),
    });
    const createTx = locked({ skill: { findUnique: jest.fn().mockResolvedValue({ ...base, id: "skill-1", approved_revision: base }) }, skillRevision: { findFirst: jest.fn(async () => { events.push("create-read"); return base; }), create: jest.fn().mockResolvedValue(base) } });
    await new SkillLifecycleRepository(txFor(createTx)).createRevision("skill-1", "author", { content: "# next" });
    expect(events.indexOf("lock")).toBeLessThan(events.indexOf("create-read"));
    expect(rawCalls[0]).toEqual(["skill-1"]);

    events.length = 0;
    const rejected = { ...base, id: "rev-2", revision_number: 2, status: "rejected" };
    const reopenTx = locked({ skillRevision: { findFirst: jest.fn().mockResolvedValueOnce(rejected).mockImplementationOnce(async () => { events.push("reopen-read"); return rejected; }), create: jest.fn().mockResolvedValue(base) } });
    await new SkillLifecycleRepository(txFor(reopenTx)).reopenRevision("skill-1", "rev-2", "author");
    expect(events.indexOf("lock")).toBeLessThan(events.indexOf("reopen-read"));

    events.length = 0;
    const updateTx = locked({ skill: { findUnique: jest.fn().mockResolvedValue({ ...base, id: "skill-1", approved_revision: base }), update: jest.fn().mockResolvedValue(base) }, skillRevision: { findFirst: jest.fn(async () => { events.push("update-read"); return base; }), create: jest.fn().mockResolvedValue(base) } });
    await new SkillLifecycleRepository(txFor(updateTx)).updateSkillWithDraft("skill-1", "author", { content: "# next" });
    expect(events.indexOf("lock")).toBeLessThan(events.indexOf("update-read"));
  });


  it("appends exactly one hydrated draft revision for a metadata edit", async () => {
    const revisions: Array<Record<string, unknown>> = [
      {
        id: "rev-1",
        skill_id: "skill-1",
        revision_number: 1,
        name: "Original",
        description: "Original description",
        content: "# body",
        category: "other",
        version: "1.0.0",
        supported_agents: [],
        status: "draft",
        origin_kind: "manual",
        source_repo: null,
        source_path: null,
        source_branch: null,
        source_commit: null,
        source_url: null,
        imported_at: null,
      },
    ];
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
      skill: {
        findUnique: jest.fn().mockResolvedValue({
          id: "skill-1",
          version: "1.0.0",
          approved_revision: null,
        }),
      },
      skillRevision: {
        findFirst: jest.fn(async () => revisions.at(-1)),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const revision = { ...data, id: "rev-2" };
          revisions.push(revision);
          return revision;
        }),
      },
    };
    const repository = new SkillLifecycleRepository(txFor(tx));

    const result = await repository.updateSkillWithDraft(
      "skill-1",
      "author-1",
      { name: "Updated", description: "Updated description" },
    );

    expect(result).toEqual(
      expect.objectContaining({
        id: "rev-2",
        name: "Updated",
        description: "Updated description",
        status: "draft",
      }),
    );
    expect(revisions).toHaveLength(2);
  });

  it("composes sequential field edits from the latest workspace revision", async () => {
    const approved = {
      id: "approved-1",
      skill_id: "skill-1",
      revision_number: 1,
      name: "Original",
      description: "Original description",
      content: "# body",
      category: "other",
      version: "1.0.0",
      supported_agents: [],
      status: "approved",
      origin_kind: "manual",
      source_repo: null,
      source_path: null,
      source_branch: null,
      source_commit: null,
      source_url: null,
      imported_at: null,
      artifact: null,
    };
    const revisions = [approved];
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
      skill: {
        findUnique: jest.fn().mockResolvedValue({
          id: "skill-1",
          is_active: true,
          version: "1.0.0",
          approved_revision: approved,
        }),
      },
      skillRevision: {
        findFirst: jest.fn(async () => revisions.at(-1)),
        create: jest.fn(
          async ({ data }: { data: (typeof approved) & { id?: string } }) => {
            const revision = {
              ...data,
              id: `draft-${revisions.length}`,
              artifact: null,
            };
            revisions.push(revision);
            return revision;
          },
        ),
      },
    };
    const repository = new SkillLifecycleRepository(txFor(tx));

    await repository.updateSkillWithDraft(
      "skill-1",
      "author-1",
      { name: "Renamed" },
    );
    const second = await repository.updateSkillWithDraft(
      "skill-1",
      "author-1",
      { description: "Second edit" },
    );

    expect(second).toEqual(
      expect.objectContaining({
        name: "Renamed",
        description: "Second edit",
        revision_number: 3,
      }),
    );
    expect(revisions).toHaveLength(3);
  });

  it("restores a source package into one new draft without moving the approved pointer", async () => {
    const source = {
      id: "rev-1",
      skill_id: "skill-1",
      revision_number: 1,
      name: "Historical",
      description: "Historical description",
      content: "---\nname: historical\ndescription: Historical description\n---\n# Body",
      category: "frontend",
      version: "1.0.0",
      supported_agents: ["claude"],
      status: "approved",
      origin_kind: "github",
      source_repo: "org/repo",
      source_path: "SKILL.md",
      source_branch: "main",
      source_commit: "abc123",
      source_url: "https://example.test/source",
      imported_at: new Date("2026-09-01T00:00:00.000Z"),
      artifact: {
        files: [
          {
            path: "SKILL.md",
            content: Buffer.from(
              "---\nname: historical\ndescription: Historical description\n---\n# Body",
            ),
            kind: "file",
          },
          {
            path: "references/guide.md",
            content: Buffer.from("# Guide"),
            kind: "file",
          },
        ],
        license: "MIT",
        origin: { repository: "org/repo" },
        compatibility: { claude: "compatible" },
      },
    };
    const latest = { ...source, id: "approved-2", revision_number: 2, version: "1.0.1" };
    const approvedPointer = "approved-2";
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
      skill: {
        findUnique: jest.fn().mockResolvedValue({
          id: "skill-1",
          is_active: true,
          approved_revision_id: approvedPointer,
        }),
      },
      skillRevision: {
        findFirst: jest.fn()
          .mockResolvedValueOnce(source)
          .mockResolvedValueOnce(latest),
        create: jest.fn().mockImplementation(
          async ({ data }: { data: Record<string, unknown> }) => ({
            ...data,
            id: "restored-3",
          }),
        ),
      },
    };
    const prisma = txFor(tx);
    const repository = new SkillLifecycleRepository(prisma);

    const restored = await repository.restoreRevision(
      "skill-1",
      "rev-1",
      "author-1",
    );

    expect(restored).toEqual(
      expect.objectContaining({
        id: "restored-3",
        revision_number: 3,
        name: "Historical",
        content: source.content,
        category: "frontend",
        status: "draft",
        created_by: "author-1",
      }),
    );
    expect(tx.skillRevision.create).toHaveBeenCalledTimes(1);
    const artifactCreate = prisma.skillRevisionArtifact.create as unknown as jest.Mock;
    expect(artifactCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        revision_id: "restored-3",
        license: "MIT",
        files: {
          create: expect.arrayContaining([
            expect.objectContaining({
              path: "SKILL.md",
              content: Buffer.from(source.content),
            }),
            expect.objectContaining({
              path: "references/guide.md",
              content: Buffer.from("# Guide"),
            }),
          ]),
        },
      }),
    });
    expect(tx.skill).not.toHaveProperty("update");
    expect(tx.skill.findUnique).toHaveBeenCalledWith({
      where: { id: "skill-1" },
      select: { id: true, is_active: true },
    });
  });

  it("does not restore a revision owned by another skill", async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
      skill: {
        findUnique: jest.fn().mockResolvedValue({
          id: "skill-1",
          is_active: true,
        }),
      },
      skillRevision: {
        findFirst: jest.fn().mockResolvedValueOnce(null),
        create: jest.fn(),
      },
    };
    const repository = new SkillLifecycleRepository(txFor(tx));

    await expect(
      repository.restoreRevision("skill-1", "other-skill-revision", "author-1"),
    ).rejects.toThrow("Revision not found");
    expect(tx.skillRevision.create).not.toHaveBeenCalled();
  });

  it("rolls back the draft revision when its canonical artifact cannot persist", async () => {
    const base = {
      id: "rev-1",
      skill_id: "skill-1",
      revision_number: 1,
      name: "Original",
      description: null,
      content: "# body",
      category: "other",
      version: "1.0.0",
      supported_agents: [],
      status: "draft",
      origin_kind: "manual",
      source_repo: null,
      source_path: null,
      source_branch: null,
      source_commit: null,
      source_url: null,
      imported_at: null,
    };
    let revisions = [base as Record<string, unknown>];
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
      skill: {
        findUnique: jest.fn().mockResolvedValue({
          id: "skill-1",
          version: "1.0.0",
          approved_revision: null,
        }),
      },
      skillRevision: {
        findFirst: jest.fn(async () => revisions.at(-1)),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const revision = { ...data, id: "rev-2" };
          revisions.push(revision);
          return revision;
        }),
      },
      skillRevisionArtifact: {
        create: jest.fn().mockRejectedValue(new Error("artifact insert failed")),
      },
    };
    const prisma = {
      $transaction: jest.fn(
        async (callback: (client: typeof tx) => Promise<unknown>) => {
          const before = [...revisions];
          try {
            return await callback(tx);
          } catch (error) {
            revisions = before;
            throw error;
          }
        },
      ),
    } as unknown as PrismaService;
    const repository = new SkillLifecycleRepository(prisma);

    await expect(
      repository.updateSkillWithDraft("skill-1", "author-1", {
        name: "Updated",
      }),
    ).rejects.toThrow("artifact insert failed");
    expect(revisions).toEqual([base]);
  });

  it("does not let a second allocator read until its advisory-lock gate releases", async () => {
    const base = { id: "rev-1", revision_number: 1, name: "Skill", description: null, content: "# body", category: "other", version: "1.0.0", supported_agents: [], origin_kind: "manual", source_repo: null, source_path: null, source_branch: null, source_commit: null, source_url: null, imported_at: null };
    let releaseSecondLock!: () => void;
    const secondLock = new Promise<void>((resolve) => { releaseSecondLock = resolve; });
    let signalFirstRead!: () => void;
    const firstRead = new Promise<void>((resolve) => { signalFirstRead = resolve; });
    let locks = 0;
    let allocationReads = 0;
    const tx = {
      $queryRaw: jest.fn(async () => {
        if (++locks === 2) await secondLock;
        return [{ locked: true }];
      }),
      skill: { findUnique: jest.fn().mockResolvedValue({ ...base, id: "skill-1", approved_revision: base }) },
      skillRevision: {
        findFirst: jest.fn(async () => {
          if (++allocationReads === 1) signalFirstRead();
          return base;
        }),
        create: jest.fn().mockResolvedValue(base),
      },
    };
    const repository = new SkillLifecycleRepository(txFor(tx));
    const first = repository.createRevision("skill-1", "author-1", { content: "# one" });
    await firstRead;
    const second = repository.createRevision("skill-1", "author-2", { content: "# two" });
    await Promise.resolve();
    expect(tx.skillRevision.findFirst).toHaveBeenCalledTimes(1);
    releaseSecondLock();
    await Promise.all([first, second]);
    expect(tx.skillRevision.findFirst).toHaveBeenCalledTimes(2);
  });

  it("reopens a rejected revision as a new draft while retaining provenance", async () => {
    const rejected = {
      id: "rev-2", skill_id: "skill-1", status: "rejected", revision_number: 2,
      name: "Imported", description: "desc", content: "body", category: "other",
      version: "1.1.0", supported_agents: ["claude"], content_digest: "digest",
      origin_kind: "github", source_repo: "owner/repo", source_path: "SKILL.md",
      source_branch: "main", source_commit: "abc", source_url: "https://github.com/owner/repo/blob/main/SKILL.md",
      imported_at: new Date("2026-01-01"),
    };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
      skillRevision: {
        findFirst: jest.fn()
          .mockResolvedValueOnce(rejected)
          .mockResolvedValueOnce({ revision_number: 2 }),
        create: jest.fn().mockResolvedValue({ id: "rev-3", status: "draft" }),
      },
    };
    const repository = new SkillLifecycleRepository(txFor(tx));

    await repository.reopenRevision("skill-1", "rev-2", "author-1");

    expect(tx.skillRevision.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      skill_id: "skill-1", status: "draft",
      content: expect.stringContaining("name: imported"), content_digest: expect.any(String),
      origin_kind: "github", source_repo: "owner/repo", source_path: "SKILL.md",
      source_branch: "main", source_commit: "abc", imported_at: rejected.imported_at,
      revision_number: 3,
    }) });
  });

  it("copies current revision provenance when creating an explicit draft", async () => {
    const base = {
      id: "rev-1", skill_id: "skill-1", status: "approved", revision_number: 1,
      name: "Imported", description: "desc", category: "other", version: "1.0.0",
      supported_agents: [], origin_kind: "github", source_repo: "owner/repo",
      source_path: "SKILL.md", source_branch: "main", source_commit: "abc",
      source_url: "https://example/SKILL.md", imported_at: new Date("2026-01-01"),
    };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
      skill: { findUnique: jest.fn().mockResolvedValue({
        id: "skill-1", name: "Skill", description: null, category: "other", content: "old",
        version: "1.0.0", supported_agents: [], source_repo: null, source_path: null,
        source_commit: null, source_url: null, imported_at: null, approved_revision: base,
      }) },
      skillRevision: {
        findFirst: jest.fn().mockResolvedValue({ revision_number: 1 }),
        create: jest.fn().mockResolvedValue({ id: "rev-2" }),
      },
    };
    const repository = new SkillLifecycleRepository(txFor(tx));

    await repository.createRevision("skill-1", "author-1", { content: "new" });

    expect(tx.skillRevision.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      origin_kind: "github", source_repo: "owner/repo", source_path: "SKILL.md",
      source_branch: "main", source_commit: "abc", source_url: "https://example/SKILL.md",
      imported_at: base.imported_at,
      version: "1.0.1",
    }) });
  });

  it("rejects a tampered revision digest at every revision read boundary without mutation", async () => {
    const tampered = { id: "rev-1", skill_id: "skill-1", content: "# body", content_digest: "0".repeat(64), status: "approved" };
    const prisma: any = {
      skill: { findUnique: jest.fn().mockResolvedValue({ approved_revision_id: "rev-1" }) },
      skillRevision: {
        findUnique: jest.fn().mockResolvedValue(tampered),
        findMany: jest.fn().mockResolvedValue([tampered]),
        findFirst: jest.fn().mockResolvedValue(tampered),
        update: jest.fn(),
      },
    };
    const repository = new SkillLifecycleRepository(prisma);

    await expect(repository.getRevision("rev-1")).rejects.toThrow("content digest");
    await expect(repository.listRevisions("skill-1")).rejects.toThrow("content digest");
    await expect(repository.getApprovedRevision("skill-1")).rejects.toThrow("content digest");
    expect(prisma.skillRevision.update).not.toHaveBeenCalled();
  });

  it("lists immutable release history by created time and ID with a consistent page", async () => {
    const prisma: any = {
      skillRevision: {
        count: jest.fn().mockResolvedValue(3),
        findMany: jest.fn().mockResolvedValue([
          { id: "rev-b", skill_id: "skill-1", version: "2.0.0", content_digest: "digest-b", status: "revoked", created_by: "author-b", changelog: "Security fix", created_at: new Date("2026-09-02"), revoked_at: new Date("2026-09-03"), revocation_reason: "Compromised", artifact: { package_digest: "a".repeat(64), origin: { repository: "org/repo" }, license: "MIT", compatibility: { agents: ["pi"] } }, skill: { scope: "team", author_id: "author-b", tenant_id: "tenant-1", team_id: "team-1" } },
          { id: "rev-a", skill_id: "skill-1", version: "1.0.0", content_digest: "digest-a", status: "deprecated", created_by: "author-a", changelog: "Initial release", created_at: new Date("2026-09-01"), deprecated_at: new Date("2026-09-02"), deprecation_reason: "Superseded", artifact: null, skill: { scope: "personal", author_id: "author-a", tenant_id: null, team_id: null } },
        ]),
      },
    };
    const repository = new SkillLifecycleRepository(prisma);

    await expect(repository.listReleaseHistory("skill-1", { limit: 2, offset: 0 })).resolves.toEqual({
      total: 3, limit: 2, offset: 0,
      data: [
        expect.objectContaining({ release_id: "rev-b", author_id: "author-b", status: "revoked", reason: "Compromised", reason_at: new Date("2026-09-03"), canonical_hash: "a".repeat(64), origin: { repository: "org/repo" }, license: "MIT", compatibility: { agents: ["pi"] }, container: { type: "team", id: "team-1" } }),
        expect.objectContaining({ release_id: "rev-a", author_id: "author-a", status: "deprecated", reason: "Superseded", reason_at: new Date("2026-09-02"), canonical_hash: null, origin: null, license: null, compatibility: null, container: { type: "personal", id: "author-a" } }),
      ],
    });
    expect(prisma.skillRevision.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { skill_id: "skill-1", status: { in: ["approved", "deprecated", "revoked"] } }, skip: 0, take: 2,
      orderBy: [{ created_at: "desc" }, { id: "desc" }],
    }));
  });

  it("projects the same nullable canonical release shape for get-release", async () => {
    const revision = {
      id: "rev-1", skill_id: "skill-1", version: "1.0.0", content_digest: "digest", status: "approved", created_by: "author-1",
      artifact: { package_digest: "b".repeat(64), origin: null, license: null, compatibility: null },
      skill: { scope: "organization", author_id: "author-1", tenant_id: "tenant-1", team_id: null },
    };
    const prisma: any = { skillRevision: { findFirst: jest.fn().mockResolvedValue(revision) } };
    const repository = new SkillLifecycleRepository(prisma);

    await expect(repository.getReleaseHistoryItem("skill-1", "rev-1")).resolves.toEqual(expect.objectContaining({
      release_id: "rev-1", canonical_hash: "b".repeat(64), origin: null, license: null,
      compatibility: null, container: { type: "organization", id: "tenant-1" },
    }));
    expect(prisma.skillRevision.findFirst).toHaveBeenCalledWith(expect.objectContaining({ include: expect.any(Object) }));
  });

  it("only returns an approved revision for the current pointer", async () => {
    const prisma: any = {
      skill: { findUnique: jest.fn().mockResolvedValue({ approved_revision_id: "rev-1" }) },
      skillRevision: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const repository = new SkillLifecycleRepository(prisma);

    await expect(repository.getApprovedRevision("skill-1")).resolves.toBeNull();
    expect(prisma.skillRevision.findFirst).toHaveBeenCalledWith({ where: {
      id: "rev-1", skill_id: "skill-1", status: "approved",
    } });
  });

  it("marks the approved pointer when listing revision history", async () => {
    const prisma: any = {
      skill: { findUnique: jest.fn().mockResolvedValue({ approved_revision_id: "rev-1" }) },
      skillRevision: { findMany: jest.fn().mockResolvedValue([
        { id: "rev-2", status: "draft" },
        { id: "rev-1", status: "approved" },
      ]) },
    };
    const repository = new SkillLifecycleRepository(prisma);

    await expect(repository.listRevisions("skill-1")).resolves.toEqual([
      { id: "rev-2", status: "draft", release_id: "rev-2", revision_id: "rev-2", lifecycle_status: "draft", is_current: false },
      { id: "rev-1", status: "approved", release_id: "rev-1", revision_id: "rev-1", lifecycle_status: "approved", is_current: true },
    ]);
  });

  it.each(["draft", "rejected"])("does not mark a %s pointer as current", async (status) => {
    const prisma: any = {
      skill: { findUnique: jest.fn().mockResolvedValue({ approved_revision_id: "rev-1" }) },
      skillRevision: { findMany: jest.fn().mockResolvedValue([
        { id: "rev-1", status },
      ]) },
    };
    const repository = new SkillLifecycleRepository(prisma);

    await expect(repository.listRevisions("skill-1")).resolves.toEqual([
      { id: "rev-1", status, release_id: "rev-1", revision_id: "rev-1", lifecycle_status: status, is_current: false },
    ]);
  });

  it("rejects edits to reviewed revisions at the persistence boundary", async () => {
    const prisma: any = {
      skillRevision: {
        findUnique: jest.fn().mockResolvedValue({ id: "rev-1", status: "approved" }),
        update: jest.fn(),
      },
    };
    const repository = new SkillLifecycleRepository(prisma);

    await expect(repository.updateRevisionContent("rev-1", { content: "changed" }))
      .rejects.toThrow("immutable");
    expect(prisma.skillRevision.update).not.toHaveBeenCalled();
  });

  it("rejects draft content rewrites so the canonical artifact remains immutable", async () => {
    const prisma: any = {
      skillRevision: {
        findUnique: jest.fn().mockResolvedValue({ id: "rev-1", status: "draft" }),
        update: jest.fn(),
      },
    };
    const repository = new SkillLifecycleRepository(prisma);

    await expect(repository.updateRevisionContent("rev-1", { content: "a\r\nb" }))
      .rejects.toThrow("immutable");
    expect(prisma.skillRevision.update).not.toHaveBeenCalled();
  });

  it("creates an immutable pending submission and moves only the draft revision to review", async () => {
    const revision = {
      id: "rev-1",
      skill_id: "skill-1",
      status: "draft",
      name: "Team Skill",
      description: "desc",
      content: "# body",
      version: "1.0",
      content_digest: calculateDigest("# body"),
      created_by: "historical-author",
      skill: { scope: "team", tenant_id: "tenant-1", team_id: "team-1", author_id: "author-1" },
    };
    const submission = {
      id: "submission-1",
      skill_id: "skill-1",
      revision_id: "rev-1",
      submitter_id: "submitter-1",
      owner_id: "team-1",
      scope: "team",
      tenant_id: "tenant-1",
      team_id: "team-1",
      status: "pending",
      version: "1.0",
      content_digest: revision.content_digest,
      name: revision.name,
      description: revision.description,
      content: revision.content,
      submitted_at: new Date("2026-08-20T10:00:00.000Z"),
      decided_at: null,
      decided_by: null,
      comment: "Please review",
    };
    const tx = {
      skillRevision: {
        findFirst: jest.fn().mockResolvedValue(revision),
        update: jest.fn().mockResolvedValue({ ...revision, status: "in_review" }),
      },
      skillSubmission: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(submission),
      },
    };
    const repository = new SkillLifecycleRepository(txFor(tx));

    const result = await repository.createSubmission("skill-1", "rev-1", "submitter-1", {
      ownerId: "team-1",
      tenantId: "tenant-1",
      teamId: "team-1",
      scope: "team",
      comment: "Please review",
    });

    expect(tx.skillSubmission.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      skill_id: "skill-1",
      revision_id: "rev-1",
      submitter_id: "submitter-1",
      content: "# body",
      content_digest: revision.content_digest,
      status: "pending",
    }) });
    expect(tx.skillRevision.update).toHaveBeenCalledWith({
      where: { id: "rev-1" },
      data: { status: "in_review", submitted_at: expect.any(Date) },
    });
    expect(result).toEqual(expect.objectContaining({ submission_id: "submission-1", status: "pending" }));
  });

  it("returns the persisted decision metadata for an identified submission", async () => {
    const submission = {
      id: "submission-1", skill_id: "skill-1", revision_id: "rev-1", submitter_id: "submitter-1",
      owner_id: "team-1", tenant_id: "tenant-1", team_id: "team-1", scope: "team",
      status: "rejected", name: "Skill", description: null, content: "# body", version: "1.0",
      content_digest: calculateDigest("# body"), comment: "Needs changes",
      decision_comment: "Needs changes", submitted_at: new Date("2026-08-20T10:00:00.000Z"),
      decided_at: new Date("2026-08-20T11:00:00.000Z"), decided_by: "reviewer-1",
      created_at: new Date("2026-08-20T10:00:00.000Z"), updated_at: new Date("2026-08-20T11:00:00.000Z"),
      revision: { created_by: "historical-author" },
    };
    const prisma = {
      skillSubmission: { findFirst: jest.fn().mockResolvedValue(submission) },
    };
    const repository = new SkillLifecycleRepository(prisma as unknown as PrismaService);

    await expect(repository.getSubmission("skill-1", "submission-1")).resolves.toEqual(expect.objectContaining({
      submission_id: "submission-1",
      author_id: "historical-author",
      status: "rejected",
      decided_by: "reviewer-1",
      decision_comment: "Needs changes",
    }));
  });

  it("rejects a second pending submission before any mutation", async () => {
    const tx = {
      skillRevision: {
        findFirst: jest.fn().mockResolvedValue({
          id: "rev-1", skill_id: "skill-1", status: "draft", name: "Skill",
          description: null, content: "# body", version: "1.0",
          content_digest: calculateDigest("# body"), created_by: "author-1",
          skill: { scope: "team", tenant_id: "tenant-1", team_id: "team-1" },
        }),
        update: jest.fn(),
      },
      skillSubmission: { findFirst: jest.fn().mockResolvedValue({ id: "existing" }), create: jest.fn() },
    };
    const repository = new SkillLifecycleRepository(txFor(tx));

    await expect(repository.createSubmission("skill-1", "rev-1", "submitter-1", {
      ownerId: "team-1", tenantId: "tenant-1", teamId: "team-1", scope: "team",
    })).rejects.toThrow("pending submission");
    expect(tx.skillRevision.update).not.toHaveBeenCalled();
    expect(tx.skillSubmission.create).not.toHaveBeenCalled();
  });

  it("rejects a persistence-level container mismatch before creating a submission", async () => {
    const tx = {
      skillRevision: {
        findFirst: jest.fn().mockResolvedValue({
          id: "rev-1", skill_id: "skill-1", status: "draft", name: "Skill",
          description: null, content: "# body", version: "1.0",
          content_digest: calculateDigest("# body"), created_by: "author-1",
          skill: { scope: "team", tenant_id: "tenant-1", team_id: "team-1" },
        }),
        update: jest.fn(),
      },
      skillSubmission: { findFirst: jest.fn(), create: jest.fn() },
    };
    const repository = new SkillLifecycleRepository(txFor(tx));

    await expect(repository.createSubmission("skill-1", "rev-1", "submitter-1", {
      ownerId: "tenant-1", tenantId: "tenant-1", teamId: null, scope: "organization",
    })).rejects.toThrow("container does not match");
    expect(tx.skillSubmission.create).not.toHaveBeenCalled();
    expect(tx.skillRevision.update).not.toHaveBeenCalled();
  });

  it.each(["approved", "in_review", "rejected"])(
    "rejects %s revisions without creating a submission or mutating lifecycle",
    async (status) => {
      const tx = {
        skillRevision: {
          findFirst: jest.fn().mockResolvedValue({
            id: "rev-1", skill_id: "skill-1", status, name: "Skill",
            description: null, content: "# body", version: "1.0",
            content_digest: calculateDigest("# body"), created_by: "author-1",
            skill: { scope: "team", tenant_id: "tenant-1", team_id: "team-1" },
          }),
          update: jest.fn(),
        },
        skillSubmission: { findFirst: jest.fn(), create: jest.fn() },
      };
      const repository = new SkillLifecycleRepository(txFor(tx));

      await expect(repository.createSubmission("skill-1", "rev-1", "submitter-1", {
        ownerId: "team-1", tenantId: "tenant-1", teamId: "team-1", scope: "team",
      })).rejects.toThrow("Only draft revisions");
      expect(tx.skillSubmission.create).not.toHaveBeenCalled();
      expect(tx.skillRevision.update).not.toHaveBeenCalled();
    },
  );
});

function calculateDigest(content: string): string {
  return calculateSkillDigest(content);
}
