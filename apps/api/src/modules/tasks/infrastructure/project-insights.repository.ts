import { Injectable } from "@nestjs/common";
import { Prisma, SpecStatus, TaskStatus } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";

export interface GraphTaskFilter {
  spec_id?: string;
  epic_id?: string;
  include_done: boolean;
  include_cancelled: boolean;
}

/** Read-only aggregates of a project: task graph and overview KPIs (no N+1, no full spec scans). */
@Injectable()
export class ProjectInsightsRepository {
  constructor(private readonly db: PrismaService) {}

  async graphTasks(tenantId: string, projectId: string, filter: GraphTaskFilter) {
    const excluded: TaskStatus[] = [];
    if (!filter.include_done) excluded.push(TaskStatus.done);
    if (!filter.include_cancelled) excluded.push(TaskStatus.cancelled);
    const where: Prisma.TaskWhereInput = {
      tenant_id: tenantId,
      project_id: projectId,
      spec: { deleted_at: null, ...(filter.epic_id ? { epic_id: filter.epic_id } : {}) },
      ...(filter.spec_id ? { spec_id: filter.spec_id } : {}),
      ...(excluded.length ? { status: { notIn: excluded } } : {}),
    };
    const rows = await this.db.task.findMany({
      where,
      select: {
        id: true,
        key: true,
        title: true,
        status: true,
        priority: true,
        spec_id: true,
        assignee_id: true,
        spec: { select: { key: true } },
      },
      orderBy: [{ spec: { created_at: "asc" } }, { position: "asc" }, { created_at: "asc" }],
    });
    return rows.map(({ spec, ...task }) => ({ ...task, spec_key: spec.key }));
  }

  /** Status of every task of the project (to compute `blocked` against hidden dependencies). */
  async taskStatuses(tenantId: string, projectId: string): Promise<Map<string, TaskStatus>> {
    const rows = await this.db.task.findMany({
      where: { tenant_id: tenantId, project_id: projectId },
      select: { id: true, status: true },
    });
    return new Map(rows.map((r) => [r.id, r.status]));
  }

  async specCountsByStatus(tenantId: string, projectId: string): Promise<Map<SpecStatus, number>> {
    const groups = await this.db.spec.groupBy({
      by: ["status"],
      where: { tenant_id: tenantId, project_id: projectId, deleted_at: null },
      _count: { _all: true },
    });
    return new Map(groups.map((g) => [g.status, g._count._all]));
  }

  async taskCountsByStatus(tenantId: string, projectId: string): Promise<Map<TaskStatus, number>> {
    const groups = await this.db.task.groupBy({
      by: ["status"],
      where: { tenant_id: tenantId, project_id: projectId, spec: { deleted_at: null } },
      _count: { _all: true },
    });
    return new Map(groups.map((g) => [g.status, g._count._all]));
  }

  async specsDoneSince(tenantId: string, projectId: string, since: Date): Promise<number> {
    return this.db.spec.count({
      where: { tenant_id: tenantId, project_id: projectId, deleted_at: null, status: SpecStatus.done, done_at: { gte: since } },
    });
  }

  /** Average `done_at - approved_at` in days of done specs having both timestamps (null when none). */
  async avgApprovedToDoneDays(tenantId: string, projectId: string): Promise<number | null> {
    const rows = await this.db.$queryRaw<Array<{ avg_seconds: unknown }>>`
      SELECT AVG(EXTRACT(EPOCH FROM (done_at - approved_at))) AS avg_seconds
      FROM specs
      WHERE tenant_id = ${tenantId}
        AND project_id = ${projectId}
        AND deleted_at IS NULL
        AND status::text = 'done'
        AND done_at IS NOT NULL
        AND approved_at IS NOT NULL`;
    const value = rows[0]?.avg_seconds;
    if (value === null || value === undefined) return null;
    const seconds = Number(value);
    return Number.isFinite(seconds) ? seconds / 86_400 : null;
  }

  async epicsOfProject(tenantId: string, projectId: string) {
    return this.db.epic.findMany({
      where: { tenant_id: tenantId, project_id: projectId },
      select: { id: true, key: true, title: true, status: true },
      orderBy: [{ position: "asc" }, { created_at: "asc" }],
    });
  }
}
