import { AgentRunBindingService } from "../../../../modules/agent-runs/agent-run-binding.service.js";
import { AgentRunBindingRepository } from "../../../../modules/agent-runs/infrastructure/agent-run-binding.repository.js";
import { ProjectAccessService } from "../../../../modules/projects/shared/project-access.service.js";

/**
 * ALY-201.5: AC-06, AC-22, BR-05, D-12. The REAL service, repository and ProjectAccessService run on a recording
 * Prisma double and a recording permissions double; every call is logged so query counts can be compared.
 */
const TENANT = "tenant-1";
const OTHER_TENANT = "tenant-2";
const USER = "user-1";
const TEAM = "team-1";
const CTX = { tenantId: TENANT, userId: USER };

interface SpecRow {
  id: string;
  key: string;
  tenant_id: string;
  project_id: string;
  deleted_at: Date | null;
  project: { id: string; team_id: string; deleted_at: Date | null; team: { deleted_at: Date | null } };
}
interface TaskRow {
  id: string;
  key: string;
  tenant_id: string;
  spec_id: string;
  spec: SpecRow;
}

const spec = (id: string, key: string, over: Partial<SpecRow> = {}): SpecRow => ({
  id,
  key,
  tenant_id: TENANT,
  project_id: "p1",
  deleted_at: null,
  project: { id: "p1", team_id: TEAM, deleted_at: null, team: { deleted_at: null } },
  ...over,
});
const task = (id: string, key: string, owner: SpecRow): TaskRow => ({ id, key, tenant_id: owner.tenant_id, spec_id: owner.id, spec: owner });

const S1 = spec("s1", "ALY-1");
const S2 = spec("s2", "ALY-2");
const S_OTHER_TEAM = spec("s3", "ALY-3", { project: { id: "p2", team_id: "team-x", deleted_at: null, team: { deleted_at: null } } });
const S_DELETED = spec("s4", "ALY-4", { deleted_at: new Date("2026-10-01T00:00:00Z") });
const S_FOREIGN = spec("s5", "ALY-5", { tenant_id: OTHER_TENANT });
const T1 = task("t1", "ALY-1.1", S1);
const T2 = task("t2", "ALY-2.1", S2);
const T_OTHER_TEAM = task("t3", "ALY-3.1", S_OTHER_TEAM);

function build(opts: { teams?: string[]; select?: boolean; manage?: boolean } = {}) {
  const log: string[] = [];
  const specs = [S1, S2, S_OTHER_TEAM, S_DELETED, S_FOREIGN];
  const tasks = [T1, T2, T_OTHER_TEAM];
  const wheres: Array<{ op: string; where: Record<string, unknown> }> = [];
  const prisma = {
    spec: {
      findFirst: jest.fn(async (args: { where: { tenant_id: string; key: string; deleted_at: null } }) => {
        log.push("spec.findFirst");
        wheres.push({ op: "spec", where: args.where });
        return (
          specs.find(
            (r) => r.tenant_id === args.where.tenant_id && r.key === args.where.key && r.deleted_at === null && r.project.deleted_at === null,
          ) ?? null
        );
      }),
    },
    task: {
      findFirst: jest.fn(async (args: { where: { tenant_id: string; key: string } }) => {
        log.push("task.findFirst");
        wheres.push({ op: "task", where: args.where });
        return (
          tasks.find(
            (r) =>
              r.tenant_id === args.where.tenant_id &&
              r.key === args.where.key &&
              r.spec.deleted_at === null &&
              r.spec.project.deleted_at === null,
          ) ?? null
        );
      }),
    },
    teamMember: {
      findMany: jest.fn(async (args: { where: { user_id: string; team: { tenant_id: string } } }) => {
        log.push("teamMember.findMany");
        wheres.push({ op: "teamMember", where: args.where });
        // the user belongs to team-1 in the credential tenant and to team-9 in the other tenant
        const rows = [
          { team_id: TEAM, tenant: TENANT },
          { team_id: "team-9", tenant: OTHER_TENANT },
        ].filter((m) => m.tenant === args.where.team.tenant_id);
        return (opts.teams ?? rows.map((r) => r.team_id)).length === 0 ? [] : (opts.teams ? opts.teams.map((team_id) => ({ team_id })) : rows.map((r) => ({ team_id: r.team_id })));
      }),
    },
  };
  const permissions = {
    grantedActions: jest.fn(async (_u: string, _t: string, _m: string, actions: string[]) => {
      log.push("grantedActions");
      return new Set(actions.filter((a) => (a === "select" ? opts.select !== false : opts.manage === true)));
    }),
  };
  const access = new ProjectAccessService(prisma as never, permissions as never);
  const service = new AgentRunBindingService(new AgentRunBindingRepository(prisma as never), access);
  return { service, log, wheres, prisma, permissions };
}

describe("AgentRunBindingService.resolve", () => {
  it("AC-06: a readable spec key yields ids and the project's team, never the key", async () => {
    const { service } = build();
    const res = await service.resolve(CTX, { spec: "ALY-1" });
    expect(res).toEqual({ bound: true, specId: "s1", projectId: "p1", teamId: TEAM });
    expect(JSON.stringify(res)).not.toContain("ALY-");
  });

  it("a readable task key fixes its spec", async () => {
    const { service } = build();
    expect(await service.resolve(CTX, { task: "ALY-1.1" })).toEqual({
      bound: true,
      specId: "s1",
      taskId: "t1",
      projectId: "p1",
      teamId: TEAM,
    });
  });

  it("AC-22: a task outside the given spec is ignored, the spec still binds", async () => {
    const { service } = build();
    expect(await service.resolve(CTX, { spec: "ALY-1", task: "ALY-2.1" })).toEqual({
      bound: true,
      specId: "s1",
      projectId: "p1",
      teamId: TEAM,
    });
  });

  it("a task inside the given spec is stored with it", async () => {
    const { service } = build();
    const res = await service.resolve(CTX, { spec: "ALY-1", task: "ALY-1.1" });
    expect(res).toMatchObject({ bound: true, specId: "s1", taskId: "t1" });
  });

  it("AC-22: an unreadable task (project's team not the user's) stores nothing", async () => {
    const { service } = build();
    expect(await service.resolve(CTX, { task: "ALY-3.1" })).toEqual({ bound: false });
  });

  it("AC-06: missing, deleted, foreign-tenant and unreadable specs all answer the same {bound:false}", async () => {
    for (const key of ["ALY-99", "ALY-4", "ALY-5", "ALY-3"]) {
      const { service } = build();
      expect(await service.resolve(CTX, { spec: key })).toEqual({ bound: false });
    }
  });

  it("AC-06: found, missing and unreadable keys perform the very same queries (spec key)", async () => {
    const logs: string[][] = [];
    for (const key of ["ALY-1", "ALY-99", "ALY-3", "ALY-4"]) {
      const b = build();
      await b.service.resolve(CTX, { spec: key });
      logs.push(b.log);
    }
    expect(logs[0]).toEqual(["teamMember.findMany", "spec.findFirst", "grantedActions"]);
    for (const l of logs) expect(l).toEqual(logs[0]);
  });

  it("AC-06: same queries for found, missing and unreadable task keys", async () => {
    const logs: string[][] = [];
    for (const key of ["ALY-1.1", "ALY-9.9", "ALY-3.1"]) {
      const b = build();
      await b.service.resolve(CTX, { task: key });
      logs.push(b.log);
    }
    expect(logs[0]).toEqual(["teamMember.findMany", "task.findFirst", "grantedActions"]);
    for (const l of logs) expect(l).toEqual(logs[0]);
  });

  it("AC-06: spec and task together run the same queries whatever they resolve to", async () => {
    const logs: string[][] = [];
    for (const keys of [
      { spec: "ALY-1", task: "ALY-1.1" },
      { spec: "ALY-1", task: "ALY-2.1" },
      { spec: "ALY-99", task: "ALY-99.1" },
      { spec: "ALY-3", task: "ALY-3.1" },
    ]) {
      const b = build();
      await b.service.resolve(CTX, keys);
      logs.push(b.log);
    }
    expect(logs[0]).toHaveLength(4);
    for (const l of logs) expect(l).toEqual(logs[0]);
  });

  it("with no usable key it still asks the readability check, so the work does not depend on the answer", async () => {
    const { service, log } = build();
    expect(await service.resolve(CTX, {})).toEqual({ bound: false });
    expect(log).toEqual(["teamMember.findMany", "grantedActions"]);
  });

  it("D-12: a user without teams (or without projects:select) reads nothing", async () => {
    const noTeams = build({ teams: [] });
    expect(await noTeams.service.resolve(CTX, { spec: "ALY-1" })).toEqual({ bound: false });
    const noSelect = build({ select: false });
    expect(await noSelect.service.resolve(CTX, { spec: "ALY-1" })).toEqual({ bound: false });
  });

  it("D-12: projects:manage reads a spec of a team the user is not in", async () => {
    const { service } = build({ manage: true });
    expect(await service.resolve(CTX, { spec: "ALY-3" })).toMatchObject({ bound: true, specId: "s3", teamId: "team-x" });
  });

  it("BR-02: every lookup carries the credential tenant and the membership is limited to that tenant's teams", async () => {
    const { service, wheres } = build();
    await service.resolve(CTX, { spec: "ALY-1", task: "ALY-1.1" });
    for (const w of wheres) {
      if (w.op === "teamMember") {
        expect(w.where).toMatchObject({ user_id: USER, team: { tenant_id: TENANT, deleted_at: null } });
      } else {
        expect(w.where).toMatchObject({ tenant_id: TENANT });
      }
    }
    expect(wheres.find((w) => w.op === "spec")?.where).toMatchObject({ deleted_at: null, project: { deleted_at: null, team: { deleted_at: null } } });
  });

  it("a user in two tenants gets only the credential tenant's teams (team-9 does not read tenant-2 specs from tenant-1)", async () => {
    const { service } = build();
    // S_FOREIGN lives in tenant-2: the tenant-1 credential cannot see it even by key
    expect(await service.resolve(CTX, { spec: "ALY-5" })).toEqual({ bound: false });
  });
});
