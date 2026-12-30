import { MissionRefRepository } from "../../../../modules/kb/context/mission-ref.repository.js";

function setup(found: unknown = { id: "x" }) {
  const prisma = {
    spec: { findFirst: jest.fn(async () => found) },
    task: { findFirst: jest.fn(async () => found) },
  };
  return { prisma, repository: new MissionRefRepository(prisma as never) };
}

const lookup = { tenantId: "t1", key: "ALY-42", teamIds: ["team-a", "team-b"], canManageProjects: false };

describe("MissionRefRepository predicates (AC-10, D-21)", () => {
  it("spec: tenant, key, live spec, live project and team, project team in the caller's teams", async () => {
    const { prisma, repository } = setup();
    await expect(repository.specExists(lookup)).resolves.toBe(true);
    expect(prisma.spec.findFirst).toHaveBeenCalledWith({
      where: {
        tenant_id: "t1",
        key: "ALY-42",
        deleted_at: null,
        project: { tenant_id: "t1", deleted_at: null, team: { deleted_at: null }, team_id: { in: ["team-a", "team-b"] } },
      },
      select: { id: true },
    });
    expect(prisma.task.findFirst).not.toHaveBeenCalled();
  });

  it("spec: projects:manage drops only the team membership filter", async () => {
    const { prisma, repository } = setup();
    await repository.specExists({ ...lookup, canManageProjects: true });
    const where = (prisma.spec.findFirst.mock.calls[0] as unknown as [{ where: Record<string, any> }])[0].where;
    expect(where.project).toEqual({ tenant_id: "t1", deleted_at: null, team: { deleted_at: null } });
    expect(where.tenant_id).toBe("t1");
    expect(where.deleted_at).toBeNull();
  });

  it("task: tenant, key, live parent spec, live project and team, membership", async () => {
    const { prisma, repository } = setup();
    await expect(repository.taskExists({ ...lookup, key: "ALY-42.4" })).resolves.toBe(true);
    expect(prisma.task.findFirst).toHaveBeenCalledWith({
      where: {
        tenant_id: "t1",
        key: "ALY-42.4",
        spec: { deleted_at: null },
        project: { tenant_id: "t1", deleted_at: null, team: { deleted_at: null }, team_id: { in: ["team-a", "team-b"] } },
      },
      select: { id: true },
    });
    expect(prisma.spec.findFirst).not.toHaveBeenCalled();
  });

  it("task: projects:manage drops only the membership filter", async () => {
    const { prisma, repository } = setup();
    await repository.taskExists({ ...lookup, key: "ALY-42.4", canManageProjects: true });
    const where = (prisma.task.findFirst.mock.calls[0] as unknown as [{ where: Record<string, any> }])[0].where;
    expect(where.project).toEqual({ tenant_id: "t1", deleted_at: null, team: { deleted_at: null } });
    expect(where.spec).toEqual({ deleted_at: null });
  });

  it("is false when nothing matches", async () => {
    const { repository } = setup(null);
    await expect(repository.specExists(lookup)).resolves.toBe(false);
    await expect(repository.taskExists(lookup)).resolves.toBe(false);
  });

  it("an empty team list with no manage override matches no team (never widens)", async () => {
    const { prisma, repository } = setup();
    await repository.specExists({ ...lookup, teamIds: [] });
    const where = (prisma.spec.findFirst.mock.calls[0] as unknown as [{ where: Record<string, any> }])[0].where;
    expect(where.project.team_id).toEqual({ in: [] });
  });
});
