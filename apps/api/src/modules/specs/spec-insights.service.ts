import { Injectable } from "@nestjs/common";
import { SpecAnchorKind, TaskStatus } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import { ProjectAccessService, ProjectsDbClient } from "../projects/shared/project-access.service.js";
import { ProjectsRequestContext } from "../projects/shared/projects-request-context.js";
import { notFound } from "../projects/shared/projects-errors.js";
import { ProjectAppResponse, toProjectAppResponse } from "../projects/projects.mappers.js";
import { SpecsRepository, SpecTaskRecord, SpecWithProject, TaskStats } from "./infrastructure/specs.repository.js";
import { computeCoverage, SpecCoverage, uncoveredAcKeysOf } from "./domain/spec-coverage.js";
import { isResolvedAnchor, OpenItem } from "./domain/spec-anchor-parser.js";
import { SpecDetailResponse, specWarnings, SpecWarnings, toSpecDetailResponse, UserRef } from "./specs.mappers.js";

/** `GET /specs/:id/anchors` item. */
export interface SpecAnchorResponse {
  anchor: string;
  kind: SpecAnchorKind;
  text: string;
  deprecated: boolean;
  /** `Q` anchor whose text starts with `(resolved)`: not an open item. Always false for other kinds. */
  resolved: boolean;
  version: number;
  referenced_by: string[];
}

function toAnchorResponse(
  a: { anchor: string; kind: SpecAnchorKind; text: string; deprecated: boolean; version: number },
  referencedBy: Map<string, string[]>,
): SpecAnchorResponse {
  return {
    anchor: a.anchor,
    kind: a.kind,
    text: a.text,
    deprecated: a.deprecated,
    resolved: isResolvedAnchor(a.kind, a.text),
    version: a.version,
    referenced_by: referencedBy.get(a.anchor) ?? [],
  };
}

export interface SpecContextTask {
  id: string;
  key: string;
  title: string;
  status: TaskStatus;
  position: number;
  refs: string[];
  files: string[];
  verify: string | null;
  assignee: UserRef | null;
  blocked: boolean;
  blocked_by: { key: string; status: TaskStatus }[];
}

/**
 * API plan §6.3 `SpecContext`: everything an agent needs to implement a spec, in one call.
 * `apps` are the apps LINKED to the spec (archived links included); `approvals` summarizes the
 * current version.
 */
export interface SpecContextResponse {
  project: { id: string; key: string; name: string };
  spec: Omit<SpecDetailResponse, "approvals" | "reviewers">;
  epic: { id: string; key: string; title: string; description: string | null; status: string } | null;
  anchors: SpecAnchorResponse[];
  open_items: OpenItem[];
  tasks: SpecContextTask[];
  apps: ProjectAppResponse[];
  dependencies: SpecDetailResponse["dependencies"];
  approvals: { count: number; approvers: { id: string; name: string; self_approval: boolean }[] };
  coverage: SpecCoverage;
  warnings: SpecWarnings;
}

const RESOLVED_TASK_STATUSES: readonly TaskStatus[] = [TaskStatus.done, TaskStatus.cancelled];

function toContextTask(task: SpecTaskRecord): SpecContextTask {
  const blockedBy = task.depends_on
    .map((d) => d.depends_on)
    .filter((dep) => !RESOLVED_TASK_STATUSES.includes(dep.status))
    .map((dep) => ({ key: dep.key, status: dep.status }));
  return {
    id: task.id,
    key: task.key,
    title: task.title,
    status: task.status,
    position: task.position,
    refs: task.refs,
    files: task.files,
    verify: task.verify,
    assignee: task.assignee ? { id: task.assignee.id, name: task.assignee.name } : null,
    blocked: blockedBy.length > 0,
    blocked_by: blockedBy,
  };
}

function statsOf(tasks: readonly { status: TaskStatus }[]): TaskStats {
  return {
    total: tasks.length,
    done: tasks.filter((t) => t.status === TaskStatus.done).length,
    cancelled: tasks.filter((t) => t.status === TaskStatus.cancelled).length,
  };
}

/** Read-side views of a spec: anchors, coverage (D-29) and the agent context. */
@Injectable()
export class SpecInsightsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: SpecsRepository,
    private readonly access: ProjectAccessService,
  ) {}

  /** Non-deprecated ACs without a non-cancelled task referencing them (light query; reused by specs/tasks). */
  async uncoveredAcKeys(client: ProjectsDbClient | null, tenantId: string, specId: string): Promise<string[]> {
    const db = client ?? this.prisma;
    const [anchors, tasks] = await Promise.all([
      db.specAnchor.findMany({
        where: { spec_id: specId, kind: SpecAnchorKind.AC, deprecated: false },
        select: { anchor: true, kind: true, text: true, deprecated: true },
      }),
      db.task.findMany({
        where: { tenant_id: tenantId, spec_id: specId, status: { not: TaskStatus.cancelled } },
        select: { id: true, key: true, title: true, status: true, refs: true },
      }),
    ]);
    return uncoveredAcKeysOf(computeCoverage(anchors, tasks));
  }

  async coverage(ctx: ProjectsRequestContext, idOrKey: string): Promise<SpecCoverage> {
    const spec = await this.loadOrFail(ctx, idOrKey);
    const [anchors, tasks] = await Promise.all([
      this.repository.listAnchors(this.prisma, spec.id, true),
      this.repository.tasksOfSpec(this.prisma, ctx.tenantId, spec.id),
    ]);
    return computeCoverage(anchors, tasks);
  }

  async anchors(ctx: ProjectsRequestContext, idOrKey: string, includeDeprecated = false): Promise<SpecAnchorResponse[]> {
    const spec = await this.loadOrFail(ctx, idOrKey);
    const [anchors, tasks] = await Promise.all([
      this.repository.listAnchors(this.prisma, spec.id, includeDeprecated),
      this.repository.tasksOfSpec(this.prisma, ctx.tenantId, spec.id),
    ]);
    const referencedBy = this.referencedBy(tasks);
    return anchors
      .map((a) => toAnchorResponse(a, referencedBy))
      .sort((a, b) => a.anchor.localeCompare(b.anchor, "en", { numeric: true }));
  }

  async context(ctx: ProjectsRequestContext, idOrKey: string): Promise<SpecContextResponse> {
    const loaded = await this.loadOrFail(ctx, idOrKey);
    const [detail, anchors, tasks] = await Promise.all([
      this.repository.findDetail(this.prisma, ctx.tenantId, loaded.id),
      this.repository.listAnchors(this.prisma, loaded.id, true),
      this.repository.tasksOfSpec(this.prisma, ctx.tenantId, loaded.id),
    ]);
    if (!detail) throw notFound("spec", idOrKey);

    const coverage = computeCoverage(anchors, tasks);
    const uncoveredAcs = uncoveredAcKeysOf(coverage);
    const warnings = specWarnings(detail.status, uncoveredAcs);
    const full = toSpecDetailResponse(detail, { taskStats: statsOf(tasks), uncoveredAcs });
    const { approvals, reviewers: _reviewers, ...spec } = full;
    const current = approvals.filter((a) => a.is_current_version);
    const referencedBy = this.referencedBy(tasks);

    return {
      project: { id: detail.project.id, key: detail.project.key, name: detail.project.name },
      spec,
      epic: detail.epic
        ? {
            id: detail.epic.id,
            key: detail.epic.key,
            title: detail.epic.title,
            description: detail.epic.description,
            status: detail.epic.status,
          }
        : null,
      anchors: anchors
        .filter((a) => !a.deprecated)
        .map((a) => toAnchorResponse(a, referencedBy))
        .sort((a, b) => a.anchor.localeCompare(b.anchor, "en", { numeric: true })),
      open_items: spec.open_items,
      tasks: tasks.map(toContextTask),
      apps: detail.apps.map((link) => toProjectAppResponse(link.app)).sort((a, b) => a.name.localeCompare(b.name)),
      dependencies: spec.dependencies,
      approvals: {
        count: current.length,
        approvers: current.map((a) => ({ id: a.user.id, name: a.user.name, self_approval: a.self_approval })),
      },
      coverage,
      warnings,
    };
  }

  /** Reads work in every status (done/cancelled included); BR-03 membership (or manage) required. */
  private async loadOrFail(ctx: ProjectsRequestContext, idOrKey: string): Promise<SpecWithProject> {
    const spec = await this.repository.findByIdOrKey(this.prisma, ctx.tenantId, idOrKey);
    if (!spec) throw notFound("spec", idOrKey);
    await this.access.assertCanRead(ctx, spec.project, { entity: "spec", idOrKey });
    return spec;
  }

  /** anchor → keys of non-cancelled tasks referencing it. */
  private referencedBy(tasks: readonly SpecTaskRecord[]): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const task of tasks) {
      if (task.status === TaskStatus.cancelled) continue;
      for (const ref of new Set(task.refs)) {
        const list = map.get(ref) ?? [];
        list.push(task.key);
        map.set(ref, list);
      }
    }
    return map;
  }
}
