import { Injectable } from "@nestjs/common";
import { Prisma, SpecStatus, TaskStatus, WorkPriority } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import { OPEN_PROJECT } from "../../../access/identity/open-team.js";
import { ProjectsDbClient } from "../../projects/shared/project-access.service.js";
import { parseIdOrKey } from "../../projects/shared/id-or-key.js";
import { findLegacyTarget } from "../../projects/shared/legacy-key.js";
import { PageRequest } from "../../projects/shared/pagination.dto.js";
import { ListSort, pageByKey, TaskSortField } from "../../projects/shared/list-sort.js";
import { DependencyEdge } from "../../specs/domain/dependency-graph.js";
import { RESOLVED_TASK_STATUSES } from "../domain/task-state-machine.js";
import { projectTeamSelect } from "../../projects/infrastructure/projects.repository.js";

export const taskRefSelect = { id: true, key: true, title: true, status: true } as const;
export const taskSpecSelect = { id: true, key: true, title: true, status: true, epic_id: true } as const;
/** Project of a loaded task; `team` feeds the team label of dependency responses (ALY-24 AC-11, D-11: same query). */
export const taskProjectSelect = { id: true, key: true, team_id: true, status: true, team: { select: projectTeamSelect } } as const;

/** Everything the `Task` response needs (list item), in one query. */
export const taskListInclude = {
  spec: { select: taskSpecSelect },
  project: { select: { team: { select: projectTeamSelect } } },
  assignee: { select: { id: true, name: true } },
  depends_on: { select: { depends_on: { select: taskRefSelect } } },
} satisfies Prisma.TaskInclude;

/** `TaskDetail` adds the dependents (`blocks`). */
export const taskDetailInclude = {
  ...taskListInclude,
  blocks: { select: { task: { select: taskRefSelect } } },
} satisfies Prisma.TaskInclude;

/** A task loaded for a write: with its project (team, archive status) and spec. */
export const taskWriteInclude = {
  project: { select: taskProjectSelect },
  spec: { select: taskSpecSelect },
} satisfies Prisma.TaskInclude;

export type TaskListRecord = Prisma.TaskGetPayload<{ include: typeof taskListInclude }>;
export type TaskDetailRecord = Prisma.TaskGetPayload<{ include: typeof taskDetailInclude }>;
export type TaskWithContext = Prisma.TaskGetPayload<{ include: typeof taskWriteInclude }>;

export interface TaskListFilter {
  project_id?: string;
  /** Caller's teams (ALY-15 BR-04); an empty list matches nothing, it never drops the filter. */
  team_ids?: string[];
  spec_id?: string;
  epic_id?: string;
  statuses?: TaskStatus[];
  include_done: boolean;
  include_cancelled: boolean;
  assignee_id?: string;
  blocked?: boolean;
  priorities?: WorkPriority[];
  sort?: ListSort<TaskSortField>;
}

export interface TaskNextFilter {
  project_id?: string;
  /** Caller's teams (ALY-15 BR-04); an empty list matches nothing, it never drops the filter. */
  team_ids?: string[];
  spec_id?: string;
  assignee_id?: string;
}

/** Specs whose tasks may be started (design §7.1). */
const STARTABLE_SPEC_STATUSES: SpecStatus[] = [SpecStatus.approved, SpecStatus.in_progress];

/** "Has at least one dependency that is not done/cancelled". */
const BLOCKED_WHERE: Prisma.TaskWhereInput = {
  depends_on: { some: { depends_on: { status: { notIn: [...RESOLVED_TASK_STATUSES] } } } },
};

/** Team scope through the projects(tenant_id, team_id) index (ALY-15 BR-04, NFR-01). */
const teamScope = (teamIds: string[]): Prisma.TaskWhereInput => ({ project: { team_id: { in: teamIds } } });

/** Default task order: spec (creation order), position, key creation order. */
const TASK_ORDER: Prisma.TaskOrderByWithRelationInput[] = [
  { spec: { created_at: "asc" } },
  { position: "asc" },
  { created_at: "asc" },
  { id: "asc" },
];

/**
 * Prisma queries of tasks and task dependencies. Tasks are always filtered by tenant and by
 * non-deleted spec and open project; `task_dependencies` (no tenant column) is only reached through tasks
 * already loaded for the tenant (R-02).
 */
@Injectable()
export class TasksRepository {
  constructor(private readonly db: PrismaService) {}

  private visible(tenantId: string): Prisma.TaskWhereInput {
    return { tenant_id: tenantId, spec: { deleted_at: null }, project: OPEN_PROJECT };
  }

  /** Task by UUID or key; a missed key falls back to the legacy work-item map (migrated task keys). */
  async findByIdOrKey(client: ProjectsDbClient, tenantId: string, idOrKey: string): Promise<TaskWithContext | null> {
    const found = await client.task.findFirst({
      where: { ...this.visible(tenantId), ...parseIdOrKey(idOrKey) },
      include: taskWriteInclude,
    });
    if (found) return found;
    const legacy = await findLegacyTarget(client, tenantId, idOrKey, ["task"]);
    return legacy
      ? client.task.findFirst({ where: { ...this.visible(tenantId), id: legacy.target_id }, include: taskWriteInclude })
      : null;
  }

  async findDetail(client: ProjectsDbClient, tenantId: string, taskId: string): Promise<TaskDetailRecord | null> {
    return client.task.findFirst({ where: { id: taskId, tenant_id: tenantId }, include: taskDetailInclude });
  }

  async findDetails(client: ProjectsDbClient, tenantId: string, taskIds: string[]): Promise<TaskDetailRecord[]> {
    if (taskIds.length === 0) return [];
    return client.task.findMany({ where: { id: { in: taskIds }, tenant_id: tenantId }, include: taskDetailInclude });
  }

  /**
   * Row lock on the task (lock order: project → epic → spec → task). NO KEY UPDATE serializes
   * writers of the task without blocking the KEY SHARE locks of task_dependencies inserts.
   */
  async lockTask(tx: Prisma.TransactionClient, taskId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM tasks WHERE id = ${taskId} FOR NO KEY UPDATE`;
  }

  /**
   * Reserves `count` consecutive task numbers on the spec counter (`KEY-7.n`). The UPDATE also
   * serializes concurrent creations on the same spec until the transaction ends.
   */
  async allocateTaskKeys(tx: Prisma.TransactionClient, specId: string, count: number): Promise<string[]> {
    if (!Number.isInteger(count) || count < 1) throw new Error("count must be a positive integer");
    const spec = await tx.spec.update({
      where: { id: specId },
      data: { next_task_number: { increment: count } },
      select: { key: true, next_task_number: true },
    });
    const start = spec.next_task_number - count;
    return Array.from({ length: count }, (_, i) => `${spec.key}.${start + i}`);
  }

  async nextPosition(client: ProjectsDbClient, specId: string): Promise<number> {
    const result = await client.task.aggregate({ where: { spec_id: specId }, _max: { position: true } });
    return result._max.position === null ? 0 : result._max.position + 1;
  }

  async create(tx: Prisma.TransactionClient, data: Prisma.TaskUncheckedCreateInput) {
    return tx.task.create({ data });
  }

  async createMany(tx: Prisma.TransactionClient, data: Prisma.TaskCreateManyInput[]): Promise<void> {
    if (data.length) await tx.task.createMany({ data });
  }

  async update(tx: ProjectsDbClient, taskId: string, data: Prisma.TaskUncheckedUpdateInput) {
    return tx.task.update({ where: { id: taskId }, data });
  }

  /**
   * One page. `includeTotal: false` (ALY-180 BR-01, BR-07) skips the count and omits the total: it never
   * returns a guessed or unfiltered one. Every mode shares `listWhere`, so the tenant, deleted_at, team and
   * readability predicates are in each statement. `sort=key` (natural order, not expressible in Prisma) still
   * scans the matching `{ id, key }` pairs only; the offset cap bounds how far a client can page into it.
   */
  async list(tenantId: string, filter: TaskListFilter, page: PageRequest, includeTotal = true) {
    const where = this.listWhere(tenantId, filter);
    const sort = filter.sort;
    if (sort?.field === "key") {
      const rows = await this.db.task.findMany({ where, select: { id: true, key: true } });
      const ids = pageByKey(rows, sort.direction, page);
      // `where` again (not only the ids): the page never leaves the predicate even if a row changed in between.
      const found = ids.length ? await this.db.task.findMany({ where: { AND: [where, { id: { in: ids } }] }, include: taskListInclude }) : [];
      const byId = new Map(found.map((t) => [t.id, t]));
      const items = ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
      return includeTotal ? { items, total: rows.length } : { items, total: undefined };
    }
    const orderBy: Prisma.TaskOrderByWithRelationInput[] = sort ? [{ [sort.field]: sort.direction }, ...TASK_ORDER] : TASK_ORDER;
    const pageQuery = this.db.task.findMany({ where, include: taskListInclude, orderBy, take: page.limit, skip: page.offset });
    if (!includeTotal) return { items: await pageQuery, total: undefined };
    const [items, total] = await Promise.all([pageQuery, this.db.task.count({ where })]);
    return { items, total };
  }

  listWhere(tenantId: string, filter: TaskListFilter): Prisma.TaskWhereInput {
    const and: Prisma.TaskWhereInput[] = [this.visible(tenantId)];
    if (filter.project_id) and.push({ project_id: filter.project_id });
    if (filter.team_ids) and.push(teamScope(filter.team_ids));
    if (filter.spec_id) and.push({ spec_id: filter.spec_id });
    if (filter.epic_id) and.push({ spec: { epic_id: filter.epic_id } });
    if (filter.statuses?.length) {
      and.push({ status: { in: filter.statuses } });
    } else {
      const excluded: TaskStatus[] = [];
      if (!filter.include_done) excluded.push(TaskStatus.done);
      if (!filter.include_cancelled) excluded.push(TaskStatus.cancelled);
      if (excluded.length) and.push({ status: { notIn: excluded } });
    }
    if (filter.assignee_id) and.push({ assignee_id: filter.assignee_id });
    if (filter.priorities?.length) and.push({ priority: { in: filter.priorities } });
    if (filter.blocked === true) and.push(BLOCKED_WHERE);
    if (filter.blocked === false) and.push({ NOT: BLOCKED_WHERE });
    return { AND: and };
  }

  /**
   * Next ready task (design §9 `task_next`): todo, spec approved|in_progress, project active,
   * not blocked, assigned to the filter user or unassigned; ordered by priority (critical first),
   * spec, position.
   */
  async findNext(tenantId: string, filter: TaskNextFilter): Promise<{ id: string } | null> {
    const and: Prisma.TaskWhereInput[] = [
      { tenant_id: tenantId, status: TaskStatus.todo },
      { spec: { deleted_at: null, status: { in: STARTABLE_SPEC_STATUSES } } },
      { project: { ...OPEN_PROJECT, status: "active" } },
      { NOT: BLOCKED_WHERE },
    ];
    if (filter.project_id) and.push({ project_id: filter.project_id });
    if (filter.team_ids) and.push(teamScope(filter.team_ids));
    if (filter.spec_id) and.push({ spec_id: filter.spec_id });
    if (filter.assignee_id) and.push({ OR: [{ assignee_id: filter.assignee_id }, { assignee_id: null }] });
    return this.db.task.findFirst({
      where: { AND: and },
      select: { id: true },
      orderBy: [{ priority: "asc" }, ...TASK_ORDER],
    });
  }

  /**
   * Dependents of `taskId` that are READY now: todo, every dependency done/cancelled, spec
   * approved|in_progress (same readiness rule as `findNext`, minus the project-status filter).
   */
  async readyDependentsOf(client: ProjectsDbClient, tenantId: string, taskId: string) {
    return client.task.findMany({
      where: {
        AND: [
          this.visible(tenantId),
          { status: TaskStatus.todo },
          { depends_on: { some: { depends_on_task_id: taskId } } },
          { spec: { status: { in: STARTABLE_SPEC_STATUSES } } },
          { NOT: BLOCKED_WHERE },
        ],
      },
      select: { id: true, key: true, title: true },
      orderBy: TASK_ORDER,
    });
  }

  /** Idempotency of bulk creation: tasks of the spec with any of `titles` (exact match after trim). */
  async findBySpecAndTitles(client: ProjectsDbClient, tenantId: string, specId: string, titles: string[]) {
    if (titles.length === 0) return [];
    return client.task.findMany({
      where: { tenant_id: tenantId, spec_id: specId, title: { in: titles } },
      select: { id: true, title: true, status: true, created_at: true },
      orderBy: { created_at: "asc" },
    });
  }

  /** Tasks of the tenant by ids or keys (for dependency targets). */
  async findManyByIdsOrKeys(client: ProjectsDbClient, tenantId: string, idsOrKeys: string[]) {
    if (idsOrKeys.length === 0) return [];
    const parsed = idsOrKeys.map(parseIdOrKey);
    const ids = parsed.flatMap((p) => ("id" in p ? [p.id] : []));
    const keys = parsed.flatMap((p) => ("key" in p ? [p.key] : []));
    return client.task.findMany({
      where: { ...this.visible(tenantId), OR: [{ id: { in: ids } }, { key: { in: keys } }] },
      select: { id: true, key: true, title: true, status: true, project_id: true },
    });
  }

  // ==================== Dependencies ====================

  /** All task→task edges of a project (`from` depends on `to`), for cycle detection and the graph. */
  async listProjectEdges(client: ProjectsDbClient, projectId: string): Promise<DependencyEdge[]> {
    const rows = await client.taskDependency.findMany({
      where: { task: { project_id: projectId } },
      select: { task_id: true, depends_on_task_id: true },
    });
    return rows.map((r) => ({ from: r.task_id, to: r.depends_on_task_id }));
  }

  async listDependencies(client: ProjectsDbClient, taskId: string) {
    const [dependsOn, blocks] = await Promise.all([
      client.taskDependency.findMany({ where: { task_id: taskId }, select: { depends_on: { select: taskRefSelect } } }),
      client.taskDependency.findMany({ where: { depends_on_task_id: taskId }, select: { task: { select: taskRefSelect } } }),
    ]);
    return { depends_on: dependsOn.map((d) => d.depends_on), blocks: blocks.map((b) => b.task) };
  }

  /** Dependencies of a task with their statuses (start guard). */
  async dependenciesOf(client: ProjectsDbClient, taskId: string) {
    const rows = await client.taskDependency.findMany({
      where: { task_id: taskId },
      select: { depends_on: { select: taskRefSelect } },
    });
    return rows.map((r) => r.depends_on);
  }

  async addDependencies(tx: ProjectsDbClient, edges: Array<{ task_id: string; depends_on_task_id: string }>): Promise<number> {
    if (edges.length === 0) return 0;
    const result = await tx.taskDependency.createMany({ data: edges, skipDuplicates: true });
    return result.count;
  }

  async removeDependency(tx: ProjectsDbClient, taskId: string, dependsOnId: string): Promise<number> {
    const result = await tx.taskDependency.deleteMany({ where: { task_id: taskId, depends_on_task_id: dependsOnId } });
    return result.count;
  }

  async taskKeysByIds(client: ProjectsDbClient, ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await client.task.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, key: true } });
    return new Map(rows.map((r) => [r.id, r.key]));
  }

  // ==================== Specs / anchors ====================

  /** Anchors of a spec (deprecated included) for ref validation and `refs_detail`. */
  async specAnchors(client: ProjectsDbClient, specId: string) {
    return client.specAnchor.findMany({
      where: { spec_id: specId },
      select: { anchor: true, text: true, deprecated: true },
    });
  }

  async anchorsOfSpecs(client: ProjectsDbClient, specIds: string[]) {
    if (specIds.length === 0) return [];
    return client.specAnchor.findMany({
      where: { spec_id: { in: [...new Set(specIds)] } },
      select: { spec_id: true, anchor: true, text: true, deprecated: true },
    });
  }

  async findSpec(client: ProjectsDbClient, tenantId: string, idOrKey: string) {
    return client.spec.findFirst({
      where: { tenant_id: tenantId, deleted_at: null, project: OPEN_PROJECT, ...parseIdOrKey(idOrKey) },
      select: { id: true, key: true, title: true, status: true, epic_id: true, project_id: true },
    });
  }

  async findEpic(client: ProjectsDbClient, tenantId: string, idOrKey: string) {
    return client.epic.findFirst({
      where: { tenant_id: tenantId, project: OPEN_PROJECT, ...parseIdOrKey(idOrKey) },
      select: { id: true, key: true, project_id: true },
    });
  }
}
