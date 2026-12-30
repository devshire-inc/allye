import { PrismaService } from "../../../../database/prisma.service.js";
import { SkillLifecycleRepository } from "../../../../modules/skills/infrastructure/skill-lifecycle.repository.js";

type InitialRevisionTransaction = {
  skillRevision: { create: jest.Mock };
  skillRevisionArtifact: { create: jest.Mock };
};

describe("canonical release artifact persistence", () => {
  it("persists only supplied optional provenance metadata and keeps a revision snapshot immutable", async () => {
    const tx: InitialRevisionTransaction = {
      skillRevision: {
        create: jest.fn().mockResolvedValue({ id: "revision-1" }),
      },
      skillRevisionArtifact: {
        create: jest.fn().mockResolvedValue({}),
      },
    };
    const prisma = {} as Pick<PrismaService, "skillRevision"> as PrismaService;
    const repository = new SkillLifecycleRepository(prisma);

    await repository.createInitialRevision(tx, {
      id: "skill-1",
      name: "Release skill",
      description: "A release snapshot",
      content: "---\nname: release-skill\ndescription: A release snapshot\n---\n",
      category: "other",
      version: "1.0.0",
      supported_agents: [],
    }, "author-1", {
      origin_kind: "manual",
      source_url: "https://example.test/original",
    });

    const revision = tx.skillRevision.create.mock.calls[0][0].data;
    const artifact = tx.skillRevisionArtifact.create.mock.calls[0][0].data;
    expect(revision.id).toBeUndefined();
    expect(revision.source_url).toBe("https://example.test/original");
    expect(artifact.revision_id).toBe("revision-1");
    expect(artifact.package_digest).toMatch(/^[a-f0-9]{64}$/);
    expect(artifact.origin).toBeUndefined();
    expect(artifact.license).toBeUndefined();
    expect(artifact.compatibility).toBeUndefined();
    expect(artifact.files.create).toHaveLength(1);
  });
});
