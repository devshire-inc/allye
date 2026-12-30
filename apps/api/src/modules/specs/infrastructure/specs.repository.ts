import { randomUUID } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { ActivityEntityType, Prisma, SpecAnchorKind, SpecStatus, SpecType, TaskStatus } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import { OPEN_PROJECT } from "../../../access/identity/open-team.js";
import { ProjectsDbClient } from "../../projects/shared/project-access.service.js";
import { parseIdOrKey } from "../../projects/shared/id-or-key.js";
import { findLegacyTarget } from "../../projects/shared/legacy-key.js";
import { PageRequest } from "../../projects/shared/pagination.dto.js";
import { ListSort, pageByKey, SPEC_NULLABLE_SORT_FIELDS, SpecSortField } from "../../projects/shared/list-sort.js";
import { AnchorSyncPlan } from "../domain/spec-anchor-parser.js";
import { DependencyEdge } from "../domain/dependency-graph.js";
import { computeSpecCardStats, SpecCardStats } from "../domain/spec-card-stats.js";
import { projectTeamSelect } from "../../projects/infrastructure/projects.repository.js";
import { pendingInviteTo } from "../../users/infrastructure/users.repository.js";

export const specProjectSelect = {
  id: true,
  key: true,
  name: true,
  team_id: true,
  status: true,
  team: { select: projectTeamSelect },
} as const;
export const userRefSelect = { id: true, name: true } as const;
export const specRefSelect = { id: true, key: true, title: true, status: true } as const;

/** Everything SpecDetail needs, in one query. */
export const specDetailInclude = {
  project: { select: specProjectSelect },
  epic: { select: { id: true, key: true, title: true, status: true, description: true } },
  owner: { select: userRefSelect },
  apps: { include: { app: true } },
  reviewers: { include: { user: { select: userRefSelect } }, orderBy: { created_at: "asc" } },
  approvals: { include: { user: { select: userRefSelect } }, orderBy: [{ version: "asc" }, { created_at: "asc" }] },
  depends_on: { include: { depends_on: { select: specRefSelect } } },
  consumers: { include: { spec: { select: specRefSelect } } },
} satisfies Prisma.SpecInclude;

/** Everything SpecSummary needs (no content). */
export const specSummarySelect = {
  id: true,
  key: true,
  project_id: true,
  project: { select: { team: { select: projectTeamSelect } } },
  epic: { select: { id: true, key: true, title: true } },
  title: true,
  type: true,
  status: true,
  priority: true,
  owner: { select: userRefSelect },
  tags: true,
  apps: { select: { app: { select: { id: true, name: true, archived_at: true } } } },
  current_version: true,
  updated_at: true,
  submitted_at: true,
  approved_at: true,
  done_at: true,
} satisfies Prisma.SpecSelect;

export type SpecWithProject = Prisma.SpecGetPayload<{ include: { project: { select: typeof specProjectSelect } } }>;
export type SpecDetailRecord = Prisma.SpecGetPayload<{ include: typeof specDetailInclude }>;
export type SpecSummaryRecord = Prisma.SpecGetPayload<{ select: typeof specSummarySelect }>;

export interface SpecListFilter {
  project_id?: string;
  /** Caller's teams (ALY-15 BR-04); an empty list matches nothing, it never drops the filter. */
  team_ids?: string[];
  /** Epic id, or null for loose specs (`epic_id=none`). */
  epic_id?: string | null;
  statuses?: SpecStatus[];
  include_done: boolean;
  include_cancelled: boolean;
  types?: SpecType[];
  owner_id?: string;
  app_id?: string;
  q?: string;
  stale_days?: number;
  sort?: ListSort<SpecSortField>;
}

export type SpecCommentCount = { entity_id: string; _count: { _all: number } };

/** Rows `cardStats` would otherwise query itself (anchors, tasks, comments), for a caller that already has them. */
export interface SpecCardStatsInputs {
  anchors: Array<{ spec_id: string; anchor: string }>;
  tasks: Array<{ spec_id: string; status: TaskStatus; refs: string[] }>;
  comments: SpecCommentCount[];
}

export interface TaskStats {
  total: number;
  done: number;
  cancelled: number;
}

export const EMPTY_TASK_STATS: TaskStats = { total: 0, done: 0, cancelled: 0 };

/** Task data used by coverage and context (tasks are built in F3; the table exists since F1). */
export const specTaskSelect = {
  id: true,
  key: true,
  title: true,
  status: true,
  position: true,
  refs: true,
  files: true,
  verify: true,
  assignee: { select: userRefSelect },
  depends_on: { select: { depends_on: { select: { key: true, status: true } } } },
} satisfies Prisma.TaskSelect;

export type SpecTaskRecord = Prisma.TaskGetPayload<{ select: typeof specTaskSelect }>;

/**
 * Prisma queries of specs and their child tables. Specs are always filtered by tenant and
 * `deleted_at: null`; child tables (versions, approvals, reviewers, anchors, dependencies, apps)
 * are only reached through a spec already loaded for the tenant (R-02).
 */
@Injectable()
export class SpecsRepository {
  constructor(private readonly db: PrismaService) {}

  // ==================== Specs ====================

  /**
   * Spec by UUID or key. A miss on a key falls back to the legacy work-item map, so the key of a
   * migrated feature/story/bug (incl. a story merged into a feature spec) resolves to its spec.
   */
  async findByIdOrKey(client: ProjectsDbClient, tenantId: string, idOrKey: string): Promise<SpecWithProject | null> {
    const where = { tenant_id: tenantId, deleted_at: null, project: OPEN_PROJECT };
    const include = { project: { select: specProjectSelect } };
    const found = await client.spec.findFirst({ where: { ...where, ...parseIdOrKey(idOrKey) }, include });
    if (found) return found;
    const legacy = await findLegacyTarget(client, tenantId, idOrKey, ["spec", "spec_section"]);
    return legacy ? client.spec.findFirst({ where: { ...where, id: legacy.target_id }, include }) : null;
  }

  /**
   * Spec detail by UUID or key in ONE read (ALY-180 BR-03): the same live-row predicate as `findByIdOrKey`
   * (tenant, spec not deleted, open project) and the same legacy-key fallback, with the project row the caller
   * authorizes against (`assertCanRead`) inside the record, so no second read of the spec or project is needed.
   */
  async findDetailByIdOrKey(client: ProjectsDbClient, tenantId: string, idOrKey: string): Promise<SpecDetailRecord | null> {
    const where = { tenant_id: tenantId, deleted_at: null, project: OPEN_PROJECT };
    const found = await client.spec.findFirst({ where: { ...where, ...parseIdOrKey(idOrKey) }, include: specDetailInclude });
    if (found) return found;
    const legacy = await findLegacyTarget(client, tenantId, idOrKey, ["spec", "spec_section"]);
    return legacy ? client.spec.findFirst({ where: { ...where, id: legacy.target_id }, include: specDetailInclude }) : null;
  }

  async findDetail(client: ProjectsDbClient, tenantId: string, specId: string): Promise<SpecDetailRecord | null> {
    return client.spec.findFirst({
      where: { id: specId, tenant_id: tenantId, deleted_at: null },
      include: specDetailInclude,
    });
  }

  /**
   * Row locks for a spec status change, in the module's fixed order (project → epic → spec → task):
   * the spec's current epic first, then the spec. The caller re-reads the spec afterwards.
   */
  async lockSpecChain(tx: Prisma.TransactionClient, specId: string): Promise<void> {
    const rows = await tx.$queryRaw<Array<{ epic_id: string | null }>>`SELECT epic_id FROM specs WHERE id = ${specId}`;
    const epicId = rows[0]?.epic_id;
    if (epicId) await tx.$queryRaw`SELECT id FROM epics WHERE id = ${epicId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM specs WHERE id = ${specId} FOR UPDATE`;
  }

  /** Locks epics in id order (used when a spec moves between epics, before locking the spec). */
  async lockEpics(tx: Prisma.TransactionClient, epicIds: Array<string | null | undefined>): Promise<void> {
    const ids = [...new Set(epicIds.filter((id): id is string => !!id))].sort();
    for (const id of ids) await tx.$queryRaw`SELECT id FROM epics WHERE id = ${id} FOR UPDATE`;
  }

  async lockSpec(tx: Prisma.TransactionClient, specId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM specs WHERE id = ${specId} FOR UPDATE`;
  }

  /**
   * Serializes dependency-graph changes of a project (cycle check + insert). NO KEY UPDATE does not
   * conflict with the KEY SHARE locks taken by foreign-key checks of concurrent inserts.
   */
  async lockProjectGraph(tx: Prisma.TransactionClient, projectId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM projects WHERE id = ${projectId} FOR NO KEY UPDATE`;
  }

  async create(tx: Prisma.TransactionClient, data: Prisma.SpecUncheckedCreateInput) {
    return tx.spec.create({ data });
  }

  async update(tx: ProjectsDbClient, specId: string, data: Prisma.SpecUncheckedUpdateInput) {
    return tx.spec.update({ where: { id: specId }, data });
  }

  /**
   * One page. `includeTotal: false` (ALY-180 BR-01, BR-07) skips the count and omits the total, never guessing
   * one. Every mode shares `listWhere` (tenant, deleted_at, open project, team scope). `sort=key`
   * (natural order, not expressible in Prisma) scans `{ id, key }` pairs only, bounded by the offset cap.
   */
  async list(tenantId: string, filter: SpecListFilter, page: PageRequest, onlyIds?: string[], includeTotal = true) {
    const where = this.listWhere(tenantId, filter, onlyIds);
    const sort = filter.sort;
    if (sort?.field === "key") {
      const rows = await this.db.spec.findMany({ where, select: { id: true, key: true } });
      const ids = pageByKey(rows, sort.direction, page);
      const found = ids.length
        ? await this.db.spec.findMany({ where: { AND: [where, { id: { in: ids } }] }, select: specSummarySelect })
        : [];
      const byId = new Map(found.map((s) => [s.id, s]));
      const items = ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
      return includeTotal ? { items, total: rows.length } : { items, total: undefined };
    }
    const defaultOrder: Prisma.SpecOrderByWithRelationInput[] = filter.stale_days
      ? [{ updated_at: "asc" }, { id: "asc" }]
      : [{ updated_at: "desc" }, { id: "asc" }];
    const orderBy: Prisma.SpecOrderByWithRelationInput[] = sort
      ? [
          SPEC_NULLABLE_SORT_FIELDS.includes(sort.field)
            ? { [sort.field]: { sort: sort.direction, nulls: "last" } }
            : { [sort.field]: sort.direction },
          ...defaultOrder,
        ]
      : defaultOrder;
    const pageQuery = this.db.spec.findMany({ where, select: specSummarySelect, orderBy, take: page.limit, skip: page.offset });
    if (!includeTotal) return { items: await pageQuery, total: undefined };
    const [items, total] = await Promise.all([pageQuery, this.db.spec.count({ where })]);
    return { items, total };
  }

  listWhere(tenantId: string, filter: SpecListFilter, onlyIds?: string[]): Prisma.SpecWhereInput {
    // Team scope goes through the projects(tenant_id, team_id) index (NFR-01).
    const where: Prisma.SpecWhereInput = {
      tenant_id: tenantId,
      deleted_at: null,
      project: filter.team_ids ? { ...OPEN_PROJECT, team_id: { in: filter.team_ids } } : OPEN_PROJECT,
    };
    if (filter.project_id) where.project_id = filter.project_id;
    if (filter.epic_id !== undefined) where.epic_id = filter.epic_id;
    if (filter.statuses?.length) {
      where.status = { in: filter.statuses };
    } else {
      const excluded: SpecStatus[] = [];
      if (!filter.include_done) excluded.push(SpecStatus.done);
      if (!filter.include_cancelled) excluded.push(SpecStatus.cancelled);
      if (excluded.length) where.status = { notIn: excluded };
    }
    if (filter.types?.length) where.type = { in: filter.types };
    if (filter.owner_id) where.owner_id = filter.owner_id;
    if (filter.app_id) where.apps = { some: { app_id: filter.app_id } };
    if (filter.q) {
      where.OR = [
        { title: { contains: filter.q, mode: "insensitive" } },
        { key: { contains: filter.q, mode: "insensitive" } },
        { content: { contains: filter.q, mode: "insensitive" } },
      ];
    }
    if (filter.stale_days !== undefined) {
      // Stale = in_progress without activity for N days (explicit status/flags do not apply).
      where.status = SpecStatus.in_progress;
      const cutoff = new Date(Date.now() - filter.stale_days * 86_400_000);
      where.updated_at = { lt: cutoff };
      // a task updated since the cutoff is activity (the event half is checked by specIdsWithEventsSince)
      where.tasks = { none: { updated_at: { gte: cutoff } } };
    }
    if (onlyIds) where.id = { in: onlyIds };
    return where;
  }

  /** Candidate ids for `stale_days` (unpaginated; in_progress specs only). */
  async staleCandidateIds(tenantId: string, filter: SpecListFilter): Promise<string[]> {
    const rows = await this.db.spec.findMany({ where: this.listWhere(tenantId, filter), select: { id: true } });
    return rows.map((r) => r.id);
  }

  /** Of `specIds`, the specs with at least one activity event at or after `since` (one query, ids only). */
  async specIdsWithEventsSince(tenantId: string, specIds: string[], since: Date): Promise<Set<string>> {
    if (specIds.length === 0) return new Set();
    const rows = await this.db.activityEvent.findMany({
      where: { tenant_id: tenantId, entity_type: ActivityEntityType.spec, entity_id: { in: specIds }, created_at: { gte: since } },
      select: { entity_id: true },
      distinct: ["entity_id"],
    });
    return new Set(rows.map((r) => r.entity_id));
  }

  /**
   * Latest activity per spec: spec activity events and updates of its tasks.
   * Returns a map spec_id → most recent timestamp (missing when none).
   */
  async lastActivity(tenantId: string, specIds: string[]): Promise<Map<string, Date>> {
    const result = new Map<string, Date>();
    if (specIds.length === 0) return result;
    const [events, tasks] = await Promise.all([
      this.db.activityEvent.groupBy({
        by: ["entity_id"],
        where: { tenant_id: tenantId, entity_type: ActivityEntityType.spec, entity_id: { in: specIds } },
        _max: { created_at: true },
      }),
      this.db.task.groupBy({
        by: ["spec_id"],
        where: { tenant_id: tenantId, spec_id: { in: specIds } },
        _max: { updated_at: true },
      }),
    ]);
    const bump = (id: string, at: Date | null | undefined) => {
      if (!at) return;
      const current = result.get(id);
      if (!current || at > current) result.set(id, at);
    };
    for (const e of events) bump(e.entity_id, e._max.created_at);
    for (const t of tasks) bump(t.spec_id, t._max.updated_at);
    return result;
  }

  /** Approvals on each spec's current version (one query). */
  async approvalsOnCurrent(client: ProjectsDbClient, specs: Array<{ id: string; current_version: number }>) {
    const map = new Map<string, number>();
    if (specs.length === 0) return map;
    const rows = await client.specApproval.findMany({
      where: { OR: specs.map((s) => ({ spec_id: s.id, version: s.current_version })) },
      select: { spec_id: true },
    });
    for (const row of rows) map.set(row.spec_id, (map.get(row.spec_id) ?? 0) + 1);
    return map;
  }

  /** Task counts per spec (one groupBy). */
  async taskStats(client: ProjectsDbClient, tenantId: string, specIds: string[]): Promise<Map<string, TaskStats>> {
    const map = new Map<string, TaskStats>();
    if (specIds.length === 0) return map;
    const groups = await client.task.groupBy({
      by: ["spec_id", "status"],
      where: { tenant_id: tenantId, spec_id: { in: specIds } },
      _count: { _all: true },
    });
    for (const g of groups) {
      const stats = map.get(g.spec_id) ?? { ...EMPTY_TASK_STATS };
      stats.total += g._count._all;
      if (g.status === TaskStatus.done) stats.done += g._count._all;
      if (g.status === TaskStatus.cancelled) stats.cancelled += g._count._all;
      map.set(g.spec_id, stats);
    }
    return map;
  }

  /**
   * Card stats per spec in four batched queries (contents, AC anchors, tasks, open comments),
   * whatever the number of specs. `contents` skips the content query when the caller has it.
   */
  async cardStats(
    client: ProjectsDbClient,
    tenantId: string,
    specIds: string[],
    contents?: Map<string, string>,
    preloaded?: SpecCardStatsInputs,
  ): Promise<Map<string, SpecCardStats>> {
    const result = new Map<string, SpecCardStats>();
    const ids = [...new Set(specIds)];
    if (ids.length === 0) return result;
    const [specRows, anchors, tasks, comments] = await Promise.all([
      contents
        ? Promise.resolve([...contents].map(([id, content]) => ({ id, content })))
        : client.spec.findMany({ where: { id: { in: ids }, tenant_id: tenantId }, select: { id: true, content: true } }),
      preloaded
        ? Promise.resolve(preloaded.anchors)
        : client.specAnchor.findMany({
            where: { spec_id: { in: ids }, kind: SpecAnchorKind.AC, deprecated: false },
            select: { spec_id: true, anchor: true },
          }),
      preloaded
        ? Promise.resolve(preloaded.tasks)
        : client.task.findMany({
            where: { tenant_id: tenantId, spec_id: { in: ids }, status: { not: TaskStatus.cancelled } },
            select: { spec_id: true, status: true, refs: true },
          }),
      preloaded ? Promise.resolve(preloaded.comments) : this.openCommentCounts(client, tenantId, ids),
    ]);
    const group = <T extends { spec_id: string }>(rows: T[]) => {
      const map = new Map<string, T[]>();
      for (const row of rows) map.set(row.spec_id, [...(map.get(row.spec_id) ?? []), row]);
      return map;
    };
    const anchorsBySpec = group(anchors);
    const tasksBySpec = group(tasks);
    const commentsBySpec = new Map(comments.map((c) => [c.entity_id, c._count._all]));
    const contentBySpec = new Map(specRows.map((r) => [r.id, r.content]));
    for (const id of ids) {
      result.set(
        id,
        computeSpecCardStats({
          content: contentBySpec.get(id) ?? "",
          acAnchors: (anchorsBySpec.get(id) ?? []).map((a) => a.anchor),
          tasks: tasksBySpec.get(id) ?? [],
          commentsOpen: commentsBySpec.get(id) ?? 0,
        }),
      );
    }
    return result;
  }

  /** Unresolved comments per spec (one groupBy); the `comments_open` input of the card stats. */
  async openCommentCounts(client: ProjectsDbClient, tenantId: string, specIds: string[]) {
    return client.comment.groupBy({
      by: ["entity_id"],
      where: { tenant_id: tenantId, entity_type: ActivityEntityType.spec, entity_id: { in: specIds }, resolved_at: null },
      _count: { _all: true },
    });
  }

  /**
   * Everything the spec DETAIL needs from the task and anchor tables in one parallel batch (ALY-180 BR-03):
   * the non-deprecated AC anchors and the non-cancelled tasks are read ONCE and feed both the
   * `warnings.uncovered_acs` coverage and the card stats (they used to be read twice each).
   */
  async detailCoverageInputs(client: ProjectsDbClient, tenantId: string, specId: string) {
    const [taskStats, anchors, tasks, comments] = await Promise.all([
      this.taskStats(client, tenantId, [specId]),
      client.specAnchor.findMany({
        where: { spec_id: specId, kind: SpecAnchorKind.AC, deprecated: false },
        select: { anchor: true, kind: true, text: true, deprecated: true },
      }),
      client.task.findMany({
        where: { tenant_id: tenantId, spec_id: specId, status: { not: TaskStatus.cancelled } },
        select: { id: true, key: true, title: true, status: true, refs: true },
      }),
      this.openCommentCounts(client, tenantId, [specId]),
    ]);
    return { taskStats: taskStats.get(specId), anchors, tasks, comments };
  }

  async taskStatuses(client: ProjectsDbClient, tenantId: string, specId: string): Promise<TaskStatus[]> {
    const rows = await client.task.findMany({ where: { tenant_id: tenantId, spec_id: specId }, select: { status: true } });
    return rows.map((r) => r.status);
  }

  async tasksOfSpec(client: ProjectsDbClient, tenantId: string, specId: string): Promise<SpecTaskRecord[]> {
    return client.task.findMany({
      where: { tenant_id: tenantId, spec_id: specId },
      select: specTaskSelect,
      orderBy: [{ position: "asc" }, { key: "asc" }],
    });
  }

  // ==================== Versions ====================

  async createVersion(tx: ProjectsDbClient, data: Prisma.SpecVersionUncheckedCreateInput) {
    return tx.specVersion.create({ data });
  }

  async listVersions(specId: string) {
    return this.db.specVersion.findMany({
      where: { spec_id: specId },
      select: { version: true, title: true, change_note: true, created_by: true, created_at: true },
      orderBy: { version: "desc" },
    });
  }

  async getVersion(client: ProjectsDbClient, specId: string, version: number) {
    return client.specVersion.findUnique({ where: { spec_id_version: { spec_id: specId, version } } });
  }

  async approvalsCountByVersion(specId: string): Promise<Map<number, number>> {
    const groups = await this.db.specApproval.groupBy({
      by: ["version"],
      where: { spec_id: specId },
      _count: { _all: true },
    });
    return new Map(groups.map((g) => [g.version, g._count._all]));
  }

  async usersByIds(ids: string[]) {
    if (ids.length === 0) return [];
    return this.db.user.findMany({ where: { id: { in: [...new Set(ids)] } }, select: userRefSelect });
  }

  // ==================== Anchors ====================

  async listAnchors(client: ProjectsDbClient, specId: string, includeDeprecated: boolean) {
    return client.specAnchor.findMany({
      where: { spec_id: specId, ...(includeDeprecated ? {} : { deprecated: false }) },
      orderBy: [{ kind: "asc" }, { anchor: "asc" }],
    });
  }

  /** Applies an AnchorSyncPlan: upserts present anchors, flags removed ones as deprecated. */
  async applyAnchorSync(tx: Prisma.TransactionClient, specId: string, plan: AnchorSyncPlan): Promise<void> {
    // Dedupe by anchor (last wins): ON CONFLICT DO UPDATE fails if one statement hits a key twice.
    const byAnchor = new Map<string, AnchorSyncPlan["upserts"][number]>();
    for (const u of plan.upserts) byAnchor.set(u.anchor, u);
    const upserts = [...byAnchor.values()];
    if (upserts.length) {
      const ids = upserts.map(() => randomUUID());
      const anchors = upserts.map((u) => u.anchor);
      const kinds = upserts.map((u) => u.kind);
      const texts = upserts.map((u) => u.text);
      const versions = upserts.map((u) => u.version);
      // Bound parameters only: anchor text is user-authored Markdown.
      await tx.$executeRaw`
        INSERT INTO spec_anchors (id, spec_id, anchor, kind, text, deprecated, version)
        SELECT u.id, ${specId}, u.a, u.k::"SpecAnchorKind", u.t, false, u.v
        FROM unnest(${ids}::text[], ${anchors}::text[], ${kinds}::text[], ${texts}::text[], ${versions}::int[]) AS u(id, a, k, t, v)
        ON CONFLICT (spec_id, anchor) DO UPDATE SET
          kind = EXCLUDED.kind,
          text = EXCLUDED.text,
          version = EXCLUDED.version,
          deprecated = false`;
    }
    if (plan.deprecations.length) {
      await tx.specAnchor.updateMany({
        where: { spec_id: specId, anchor: { in: plan.deprecations } },
        data: { deprecated: true },
      });
    }
  }

  // ==================== Approvals ====================

  async addApproval(tx: Prisma.TransactionClient, data: Prisma.SpecApprovalUncheckedCreateInput) {
    return tx.specApproval.create({ data, include: { user: { select: userRefSelect } } });
  }

  async findApproval(client: ProjectsDbClient, specId: string, version: number, userId: string) {
    return client.specApproval.findUnique({
      where: { spec_id_version_user_id: { spec_id: specId, version, user_id: userId } },
    });
  }

  async deleteApproval(tx: Prisma.TransactionClient, id: string) {
    return tx.specApproval.delete({ where: { id } });
  }

  async countApprovals(client: ProjectsDbClient, specId: string, version: number): Promise<number> {
    return client.specApproval.count({ where: { spec_id: specId, version } });
  }

  async approvalsOfVersion(client: ProjectsDbClient, specId: string, version: number) {
    return client.specApproval.findMany({
      where: { spec_id: specId, version },
      include: { user: { select: userRefSelect } },
      orderBy: { created_at: "asc" },
    });
  }

  // ==================== Reviewers ====================

  async listReviewers(client: ProjectsDbClient, specId: string) {
    return client.specReviewer.findMany({
      where: { spec_id: specId },
      include: { user: { select: { id: true, name: true, email: true } } },
      orderBy: { created_at: "asc" },
    });
  }

  async addReviewers(tx: ProjectsDbClient, specId: string, userIds: string[], addedBy: string): Promise<number> {
    if (userIds.length === 0) return 0;
    const result = await tx.specReviewer.createMany({
      data: userIds.map((user_id) => ({ spec_id: specId, user_id, added_by: addedBy })),
      skipDuplicates: true,
    });
    return result.count;
  }

  async removeReviewer(tx: ProjectsDbClient, specId: string, userId: string): Promise<number> {
    const result = await tx.specReviewer.deleteMany({ where: { spec_id: specId, user_id: userId } });
    return result.count;
  }

  // ==================== Dependencies ====================

  async listDependencies(client: ProjectsDbClient, specId: string) {
    const [dependsOn, consumers] = await Promise.all([
      client.specDependency.findMany({
        where: { spec_id: specId, depends_on: { deleted_at: null } },
        select: { depends_on: { select: specRefSelect } },
        orderBy: { created_at: "asc" },
      }),
      client.specDependency.findMany({
        where: { depends_on_spec_id: specId, spec: { deleted_at: null } },
        select: { spec: { select: specRefSelect } },
        orderBy: { created_at: "asc" },
      }),
    ]);
    return { depends_on: dependsOn.map((d) => d.depends_on), consumers: consumers.map((c) => c.spec) };
  }

  /** All spec→spec edges of a project (for cycle detection). */
  async projectSpecEdges(client: ProjectsDbClient, projectId: string): Promise<DependencyEdge[]> {
    const rows = await client.specDependency.findMany({
      where: { spec: { project_id: projectId, deleted_at: null } },
      select: { spec_id: true, depends_on_spec_id: true },
    });
    return rows.map((r) => ({ from: r.spec_id, to: r.depends_on_spec_id }));
  }

  async addDependency(tx: ProjectsDbClient, specId: string, dependsOnId: string): Promise<number> {
    const result = await tx.specDependency.createMany({
      data: [{ spec_id: specId, depends_on_spec_id: dependsOnId }],
      skipDuplicates: true,
    });
    return result.count;
  }

  async removeDependency(tx: ProjectsDbClient, specId: string, dependsOnId: string): Promise<number> {
    const result = await tx.specDependency.deleteMany({ where: { spec_id: specId, depends_on_spec_id: dependsOnId } });
    return result.count;
  }

  async specKeysByIds(client: ProjectsDbClient, ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await client.spec.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, key: true } });
    return new Map(rows.map((r) => [r.id, r.key]));
  }

  // ==================== Apps ====================

  async appsOfProject(client: ProjectsDbClient, projectId: string, appIds: string[]) {
    if (appIds.length === 0) return [];
    return client.projectApp.findMany({ where: { project_id: projectId, id: { in: appIds } } });
  }

  async linkedAppIds(client: ProjectsDbClient, specId: string): Promise<string[]> {
    const rows = await client.specApp.findMany({ where: { spec_id: specId }, select: { app_id: true } });
    return rows.map((r) => r.app_id);
  }

  async linkApps(tx: ProjectsDbClient, specId: string, appIds: string[]): Promise<void> {
    if (appIds.length === 0) return;
    await tx.specApp.createMany({ data: appIds.map((app_id) => ({ spec_id: specId, app_id })), skipDuplicates: true });
  }

  async unlinkApps(tx: ProjectsDbClient, specId: string, appIds: string[]): Promise<void> {
    if (appIds.length === 0) return;
    await tx.specApp.deleteMany({ where: { spec_id: specId, app_id: { in: appIds } } });
  }

  async linkedApps(client: ProjectsDbClient, specId: string) {
    const rows = await client.specApp.findMany({
      where: { spec_id: specId },
      include: { app: true },
    });
    return rows.map((r) => r.app).sort((a, b) => a.name.localeCompare(b.name));
  }

  // ==================== Team / users ====================

  /** Subset of `userIds` that are members of `teamId`, without those who have not accepted the invite yet (ALY-332 AC-25). */
  async teamMemberIds(client: ProjectsDbClient, teamId: string, userIds: string[]): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const rows = await client.teamMember.findMany({
      where: {
        team_id: teamId,
        user_id: { in: [...new Set(userIds)] },
        user: { tenant_users: { none: pendingInviteTo({ teams: { some: { id: teamId } } }) } },
      },
      select: { user_id: true },
    });
    return new Set(rows.map((r) => r.user_id));
  }

  async findEpic(client: ProjectsDbClient, tenantId: string, idOrKey: string) {
    return client.epic.findFirst({
      where: { tenant_id: tenantId, project: OPEN_PROJECT, ...parseIdOrKey(idOrKey) },
      select: { id: true, key: true, project_id: true, status: true },
    });
  }
}
