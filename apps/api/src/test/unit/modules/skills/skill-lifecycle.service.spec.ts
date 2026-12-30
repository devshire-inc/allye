import { SkillsService } from "../../../../modules/skills/skills.service.js";
import { SkillLifecycleRepository } from "../../../../modules/skills/infrastructure/skill-lifecycle.repository.js";
import { ReviewDecision } from "../../../../modules/skills/dto/lifecycle.dto.js";
import { SkillsRepository } from "../../../../modules/skills/infrastructure/skills.repository.js";
import { MarketplaceRetirementError } from "../../../../modules/skills/marketplace-retirement.js";

const user = { userId: "author-1", tenantId: null, teamId: null, permissions: [] };

describe("SkillsService simplified lifecycle", () => {
  it("does not mark a newer draft as official or current", async () => {
    const repository: any = {
      list: jest.fn().mockResolvedValue({
        data: [{
          id: "skill-1",
          scope: "personal",
          approved_revision_id: "rev-1",
          approved_revision: { id: "rev-1", status: "approved", content: "v1" },
          revisions: [{ id: "rev-2", status: "draft", content: "v2" }],
        }],
        total: 1,
        limit: 10,
        offset: 0,
      }),
    };
    const service = new SkillsService(repository as SkillsRepository, {} as SkillLifecycleRepository);

    const { data: [skill] } = await service.list(user, { limit: 10, offset: 0, officialOnly: false });

    expect(skill).toMatchObject({
      revision_id: "rev-2",
      lifecycle_status: "draft",
      approved_revision_id: "rev-1",
      is_current: false,
      is_official: false,
    });
    expect(skill.revision?.is_current).toBe(false);
  });

  it("creates a new draft when editing an approved skill", async () => {
    const skill = {
      id: "skill-1", scope: "personal", author_id: "author-1", tenant_id: null, team_id: null,
      approved_revision_id: "rev-1", approved_revision: { id: "rev-1", status: "approved", content: "v1" },
      revisions: [{ id: "rev-1", status: "approved", content: "v1" }],
    };
    const repository: any = { get: jest.fn().mockResolvedValue(skill), update: jest.fn() };
    const lifecycle: any = {
      hasLifecycleArtifacts: jest.fn().mockResolvedValue(true),
      updateSkillWithDraft: jest.fn().mockResolvedValue(skill),
    };
    const service = new SkillsService(repository as SkillsRepository, lifecycle as SkillLifecycleRepository);

    await service.update("skill-1", user, { content: "v2" });

    expect(lifecycle.updateSkillWithDraft).toHaveBeenCalledWith("skill-1", "author-1", { content: "v2" });
    expect(repository.update).not.toHaveBeenCalled();
    expect(skill.approved_revision.content).toBe("v1");
  });


  it("blocks Marketplace mutations across every lifecycle route", async () => {
    const skill = {
      id: "marketplace-skill",
      scope: "marketplace",
      author_id: "author-1",
      tenant_id: null,
      team_id: null,
    };
    const repository: any = { get: jest.fn().mockResolvedValue(skill) };
    const lifecycle: any = {
      getRevision: jest.fn().mockResolvedValue({ id: "rev-1", skill_id: skill.id }),
      createRevision: jest.fn(),
      submitRevision: jest.fn(),
      reviewRevision: jest.fn(),
      reopenRevision: jest.fn(),
    };
    const service = new SkillsService(repository as SkillsRepository, lifecycle as SkillLifecycleRepository);

    const retirementMessage = "The public marketplace was retired; use the internal Skills library.";
    await expect(service.createRevision(skill.id, user, { content: "draft" } as any))
      .rejects.toThrow(MarketplaceRetirementError);
    await expect(service.createRevision(skill.id, user, { content: "draft" } as any))
      .rejects.toThrow(retirementMessage);
    await expect(service.submitRevision(skill.id, "rev-1", user))
      .rejects.toThrow(MarketplaceRetirementError);
    await expect(service.submitRevision(skill.id, "rev-1", user))
      .rejects.toThrow(retirementMessage);
    await expect(service.reviewRevision(skill.id, "rev-1", user, { decision: ReviewDecision.APPROVE } as any))
      .rejects.toThrow(MarketplaceRetirementError);
    await expect(service.reviewRevision(skill.id, "rev-1", user, { decision: ReviewDecision.APPROVE } as any))
      .rejects.toThrow(retirementMessage);
    await expect(service.reopenRevision(skill.id, "rev-1", user))
      .rejects.toThrow(MarketplaceRetirementError);
    await expect(service.reopenRevision(skill.id, "rev-1", user))
      .rejects.toThrow(retirementMessage);

    expect(lifecycle.createRevision).not.toHaveBeenCalled();
    expect(lifecycle.submitRevision).not.toHaveBeenCalled();
    expect(lifecycle.reviewRevision).not.toHaveBeenCalled();
    expect(lifecycle.reopenRevision).not.toHaveBeenCalled();
  });

  it("preserves selected-team authorization for lifecycle writes", async () => {
    const skill = { id: "skill-1", scope: "team", team_id: "team-1", tenant_id: "tenant-1", author_id: "author-1" };
    const repository: any = { get: jest.fn().mockResolvedValue(skill) };
    const lifecycle: any = { getRevision: jest.fn().mockResolvedValue({ id: "rev-1", skill_id: "skill-1" }) };
    const service = new SkillsService(repository as SkillsRepository, lifecycle as SkillLifecycleRepository);

    await expect(service.submitRevision("skill-1", "rev-1", {
      userId: "author-1", tenantId: "tenant-1", teamId: "other-team", teamIds: ["team-1", "other-team"], permissions: [],
    })).rejects.toThrow("selected team");
  });

  it("rejects cross-resource revision submission", async () => {
    const repository: any = { get: jest.fn() };
    const lifecycle: any = {
      getRevision: jest.fn().mockResolvedValue({ id: "rev-1", skill_id: "other-skill" }),
    };
    const service = new SkillsService(repository as SkillsRepository, lifecycle as SkillLifecycleRepository);

    await expect(service.submitRevision("skill-1", "rev-1", user)).rejects.toThrow("Revision not found");
    expect(repository.get).not.toHaveBeenCalled();
  });

  it("reopens rejected revisions through the authorized skill resource", async () => {
    const skill = { id: "skill-1", scope: "personal", author_id: "author-1", tenant_id: null, team_id: null };
    const repository: any = { get: jest.fn().mockResolvedValue(skill) };
    const lifecycle: any = {
      getRevision: jest.fn().mockResolvedValue({ id: "rev-1", skill_id: "skill-1" }),
      reopenRevision: jest.fn().mockResolvedValue({ id: "rev-2", status: "draft" }),
    };
    const service = new SkillsService(repository as SkillsRepository, lifecycle as SkillLifecycleRepository);

    await expect(service.reopenRevision("skill-1", "rev-1", user)).resolves.toEqual({ id: "rev-2", status: "draft" });
    expect(lifecycle.reopenRevision).toHaveBeenCalledWith("skill-1", "rev-1", "author-1");
  });

  it("returns authorized cross-team release history but does not disclose an unreadable skill", async () => {
    const skill = {
      id: "skill-1", scope: "team", tenant_id: "tenant-1", team_id: "team-2",
      author_id: "author-1", is_active: true,
    };
    const repository: any = { get: jest.fn().mockResolvedValue(skill) };
    const lifecycle: any = {
      listReleaseHistory: jest.fn().mockResolvedValue({ data: [{ release_id: "rev-2" }], total: 1, limit: 20, offset: 0 }),
    };
    const service = new SkillsService(repository as SkillsRepository, lifecycle as SkillLifecycleRepository);
    const authorized = { userId: "member-1", tenantId: "tenant-1", teamId: "team-1", authorizedTeamIds: ["team-1", "team-2"], permissions: [] };

    await expect(service.listReleaseHistory("skill-1", authorized, { limit: 20, offset: 0 })).resolves.toMatchObject({ total: 1 });
    await expect(service.listReleaseHistory("skill-1", { ...authorized, authorizedTeamIds: ["team-1"] }, { limit: 20, offset: 0 }))
      .rejects.toThrow("Skill not found");
    expect(lifecycle.listReleaseHistory).toHaveBeenCalledTimes(1);
  });

  it("does not expose distribution or installation operations", () => {
    const service = new SkillsService({} as SkillsRepository, {} as SkillLifecycleRepository) as any;
    expect(service.createDistribution).toBeUndefined();
    expect(service.addDistributionEvidence).toBeUndefined();
    expect(service.install).toBeUndefined();
  });
});
