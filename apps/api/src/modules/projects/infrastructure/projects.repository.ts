import { Injectable } from "@nestjs/common";
import { Prisma, ProjectStatus, SpecStatus, TaskStatus } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import { OPEN_PROJECT } from "../../../access/identity/open-team.js";
import { ProjectsDbClient } from "../shared/project-access.service.js";
import { isUuid } from "../shared/id-or-key.js";
import { PageRequest } from "../shared/pagination.dto.js";

/** `team {id, name, prefix}` label of a project and of everything inside it (ALY-15 BR-05). */
export const projectTeamSelect = { id: true, name: true, prefix: true } as const;

export interface ProjectListFilter {
  team_id?: string;
  /**
   * Caller's teams (ALY-15 BR-04): when set, only projects of these teams, intersected with
   * `team_id`. An empty list matches nothing; it never drops the filter.
   */
  team_ids?: string[];
  status?: ProjectStatus;
  q?: string;
}

export interface ProjectStats {
  /** Non-cancelled specs: the denominator of `specs_done`/`specs_done_percent` (design §7.3). */
  specs_count: number;
  /** Every non-deleted spec, cancelled included. */
  specs_total: number;
  specs_done: number;
  specs_done_percent: number;
  /** Non-cancelled tasks: the denominator of `tasks_done`. */
  tasks_total: number;
  tasks_done: number;
}

export const EMPTY_PROJECT_STATS: ProjectStats = {
  specs_count: 0,
  specs_total: 0,
  specs_done: 0,
  specs_done_percent: 0,
  tasks_total: 0,
  tasks_done: 0,
};

/** Prisma queries of projects and project apps. Every query is scoped by tenant. */
@Injectable()
export class ProjectsRepository {
  constructor(private readonly db: PrismaService) {}

  async list(tenantId: string, filter: ProjectListFilter, page: PageRequest) {
    const where: Prisma.ProjectWhereInput = {
      tenant_id: tenantId,
      ...OPEN_PROJECT,
      ...this.teamWhere(filter),
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.q ? { name: { contains: filter.q, mode: "insensitive" } } : {}),
    };
    const [items, total] = await Promise.all([
      this.db.project.findMany({
        where,
        include: { team: { select: projectTeamSelect } },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        take: page.limit,
        skip: page.offset,
      }),
      this.db.project.count({ where }),
    ]);
    return { items, total };
  }

  /** Through the `projects(tenant_id, team_id)` index (NFR-01). */
  private teamWhere(filter: ProjectListFilter): Prisma.ProjectWhereInput {
    if (filter.team_ids) {
      const ids = filter.team_id ? filter.team_ids.filter((id) => id === filter.team_id) : filter.team_ids;
      return { team_id: { in: ids } };
    }
    return filter.team_id ? { team_id: filter.team_id } : {};
  }

  async findDetail(tenantId: string, projectId: string) {
    return this.db.project.findFirst({
      where: { id: projectId, tenant_id: tenantId, ...OPEN_PROJECT },
      include: {
        team: { select: projectTeamSelect },
        apps: { orderBy: [{ name: "asc" }] },
      },
    });
  }

  /** One groupBy per entity (no N+1): spec and task counts by project and status. */
  async statsFor(tenantId: string, projectIds: string[]): Promise<Map<string, ProjectStats>> {
    const stats = new Map<string, ProjectStats>();
    if (projectIds.length === 0) return stats;
    const [specGroups, taskGroups] = await Promise.all([
      this.db.spec.groupBy({
        by: ["project_id", "status"],
        where: { tenant_id: tenantId, project_id: { in: projectIds }, deleted_at: null },
        _count: { _all: true },
      }),
      this.db.task.groupBy({
        by: ["project_id", "status"],
        where: { tenant_id: tenantId, project_id: { in: projectIds } },
        _count: { _all: true },
      }),
    ]);
    const acc = new Map<string, { specs: number; specsDone: number; specsCancelled: number; tasks: number; tasksDone: number }>();
    const get = (id: string) => {
      let a = acc.get(id);
      if (!a) {
        a = { specs: 0, specsDone: 0, specsCancelled: 0, tasks: 0, tasksDone: 0 };
        acc.set(id, a);
      }
      return a;
    };
    for (const g of specGroups) {
      const a = get(g.project_id);
      a.specs += g._count._all;
      if (g.status === SpecStatus.done) a.specsDone += g._count._all;
      if (g.status === SpecStatus.cancelled) a.specsCancelled += g._count._all;
    }
    for (const g of taskGroups) {
      if (g.status === TaskStatus.cancelled) continue;
      const a = get(g.project_id);
      a.tasks += g._count._all;
      if (g.status === TaskStatus.done) a.tasksDone += g._count._all;
    }
    for (const [id, a] of acc) {
      const considered = a.specs - a.specsCancelled;
      stats.set(id, {
        specs_count: considered,
        specs_total: a.specs,
        specs_done: a.specsDone,
        specs_done_percent: considered > 0 ? Math.round((a.specsDone * 100) / considered) : 0,
        tasks_total: a.tasks,
        tasks_done: a.tasksDone,
      });
    }
    return stats;
  }

  /** Key uniqueness spans deleted projects too (unique index on tenant_id, key). */
  async findByKey(tenantId: string, key: string) {
    return this.db.project.findFirst({ where: { tenant_id: tenantId, key }, select: { id: true } });
  }

  async findByName(tenantId: string, teamId: string, name: string, excludeId?: string) {
    return this.db.project.findFirst({
      where: { tenant_id: tenantId, team_id: teamId, name, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { id: true },
    });
  }

  async findTeam(tenantId: string, teamId: string) {
    return this.db.team.findFirst({
      where: { id: teamId, tenant_id: tenantId, deleted_at: null },
      select: { id: true, name: true },
    });
  }

  async findTeams(tenantId: string, teamIds: string[]) {
    return this.db.team.findMany({
      where: { id: { in: teamIds }, tenant_id: tenantId, deleted_at: null },
      select: { id: true, name: true, prefix: true },
    });
  }

  /**
   * `team` label of a project's team (ALY-24 AC-12). No `deleted_at` filter: a project keeps
   * its label even when its team was soft-deleted.
   */
  async findTeamLabel(tenantId: string, teamId: string) {
    return this.db.team.findFirstOrThrow({
      where: { id: teamId, tenant_id: tenantId },
      select: projectTeamSelect,
    });
  }

  /** Highest N among epic/spec keys `<prefix>-N` of the tenant (0 when none). */
  async maxEntityKeyNumber(client: ProjectsDbClient, tenantId: string, prefix: string): Promise<number> {
    const pattern = `^${prefix}-([0-9]+)$`;
    const rows = await client.$queryRaw<Array<{ max: number | null }>>`
      SELECT MAX((substring(key FROM ${pattern}))::int) AS max FROM (
        SELECT key FROM epics WHERE tenant_id = ${tenantId}
        UNION ALL
        SELECT key FROM specs WHERE tenant_id = ${tenantId}
      ) k
      WHERE key ~ ${pattern}`;
    return Number(rows[0]?.max ?? 0);
  }

  async create(tx: ProjectsDbClient, data: Prisma.ProjectUncheckedCreateInput) {
    return tx.project.create({ data, include: { team: { select: projectTeamSelect }, apps: true } });
  }

  async update(tx: ProjectsDbClient, id: string, data: Prisma.ProjectUncheckedUpdateInput) {
    return tx.project.update({ where: { id }, data });
  }

  // ==================== Apps ====================

  async listApps(projectId: string, includeArchived: boolean) {
    return this.db.projectApp.findMany({
      where: { project_id: projectId, ...(includeArchived ? {} : { archived_at: null }) },
      orderBy: [{ name: "asc" }],
    });
  }

  /** `appIdOrName`: UUID or app name (unique per project, archived included). */
  async findApp(projectId: string, appIdOrName: string) {
    const value = appIdOrName.trim();
    return this.db.projectApp.findFirst({
      where: { project_id: projectId, ...(isUuid(value) ? { id: value.toLowerCase() } : { name: value }) },
    });
  }

  async findAppByName(projectId: string, name: string, excludeId?: string) {
    return this.db.projectApp.findFirst({
      where: { project_id: projectId, name, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { id: true },
    });
  }

  async createApp(tx: ProjectsDbClient, data: Prisma.ProjectAppUncheckedCreateInput) {
    return tx.projectApp.create({ data });
  }

  async updateApp(tx: ProjectsDbClient, id: string, data: Prisma.ProjectAppUncheckedUpdateInput) {
    return tx.projectApp.update({ where: { id }, data });
  }

  /**
   * ALY-15 BR-10 / NFR-02: apps whose stored normalized URL equals `normalized`, through the
   * (tenant_id, repository_url_normalized) index. Non-archived apps of active, open projects
   * only. `teamIds`: the caller's teams (an empty list matches nothing); `null` only for managers.
   */
  async findAppsByNormalizedUrl(tenantId: string, normalized: string, teamIds: string[] | null) {
    return this.db.projectApp.findMany({
      where: {
        tenant_id: tenantId,
        repository_url_normalized: normalized,
        archived_at: null,
        project: {
          tenant_id: tenantId,
          ...OPEN_PROJECT,
          status: ProjectStatus.active,
          ...(teamIds === null ? {} : { team_id: { in: teamIds } }),
        },
      },
      select: {
        id: true,
        name: true,
        repository_url: true,
        default_branch: true,
        project: { select: { id: true, key: true, name: true, team: { select: projectTeamSelect } } },
      },
      orderBy: [{ project: { key: "asc" } }, { name: "asc" }],
    });
  }
}
