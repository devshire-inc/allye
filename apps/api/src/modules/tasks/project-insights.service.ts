import { Injectable } from "@nestjs/common";
import { EpicStatus, SpecStatus, TaskStatus } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import { ProjectAccessService } from "../projects/shared/project-access.service.js";
import { ProjectsRequestContext } from "../projects/shared/projects-request-context.js";
import { notFound } from "../projects/shared/projects-errors.js";
import { EpicsRepository } from "../epics/infrastructure/epics.repository.js";
import { computeEpicProgress, EpicProgress } from "../epics/domain/epic-status.js";
import { ProjectInsightsRepository } from "./infrastructure/project-insights.repository.js";
import { TasksRepository } from "./infrastructure/tasks.repository.js";
import { buildTaskGraph, TaskGraph } from "./domain/task-graph.js";
import { TaskGraphQueryDto } from "./dto/task-filter.dto.js";

/**
 * API plan §6.1 `ProjectOverview`. Same semantics as `ProjectSummary`: `specs_count` excludes
 * cancelled specs and is the denominator of `specs_done_percent`; `specs_total` (every spec,
 * cancelled included) is kept for compatibility. Velocity and lead time only count done specs.
 */
export interface ProjectOverviewResponse {
  /** Non-cancelled specs. */
  specs_count: number;
  specs_cancelled: number;
  /** Every non-deleted spec, cancelled included (compatibility). */
  specs_total: number;
  specs_done: number;
  specs_by_status: Record<SpecStatus, number>;
  specs_done_percent: number;
  /** Non-cancelled tasks. */
  tasks_total: number;
  tasks_done: number;
  velocity_specs_per_week: number;
  avg_approved_to_done_days: number | null;
  tasks_by_status: Record<TaskStatus, number>;
  epics: { id: string; key: string; title: string; status: EpicStatus; progress: EpicProgress }[];
}

/** Velocity window: specs done in the last 4 weeks / 4. */
export const VELOCITY_WINDOW_DAYS = 28;

const round1 = (value: number) => Math.round(value * 10) / 10;

function countsOf<S extends string>(statuses: readonly S[], counts: ReadonlyMap<S, number>): Record<S, number> {
  return Object.fromEntries(statuses.map((s) => [s, counts.get(s) ?? 0])) as Record<S, number>;
}

/**
 * Project-level reads backed by tasks: the dependency graph (`GET /projects/:id/task-graph`) and the
 * Overview KPIs (`GET /projects/:id/overview`). Lives in the tasks module to avoid a
 * projects → tasks dependency. Reads need membership in the project's team or projects:manage (ALY-15 BR-03).
 */
@Injectable()
export class ProjectInsightsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: ProjectInsightsRepository,
    private readonly tasksRepository: TasksRepository,
    private readonly epicsRepository: EpicsRepository,
    private readonly access: ProjectAccessService,
  ) {}

  /** Nodes = tasks (done shown, cancelled hidden by default); edges `{from: dependency, to: dependent}`. */
  async taskGraph(ctx: ProjectsRequestContext, projectIdOrKey: string, query: TaskGraphQueryDto = {}): Promise<TaskGraph> {
    const project = await this.loadForRead(ctx, projectIdOrKey);
    let specId: string | undefined;
    let epicId: string | undefined;
    if (query.spec_id) {
      const spec = await this.tasksRepository.findSpec(this.prisma, ctx.tenantId, query.spec_id);
      if (!spec || spec.project_id !== project.id) throw notFound("spec", query.spec_id);
      specId = spec.id;
    }
    if (query.epic_id) {
      const epic = await this.tasksRepository.findEpic(this.prisma, ctx.tenantId, query.epic_id);
      if (!epic || epic.project_id !== project.id) throw notFound("epic", query.epic_id);
      epicId = epic.id;
    }
    const [tasks, edges, statuses] = await Promise.all([
      this.repository.graphTasks(ctx.tenantId, project.id, {
        spec_id: specId,
        epic_id: epicId,
        include_done: query.include_done ?? true,
        include_cancelled: query.include_cancelled ?? false,
      }),
      this.tasksRepository.listProjectEdges(this.prisma, project.id),
      this.repository.taskStatuses(ctx.tenantId, project.id),
    ]);
    return buildTaskGraph(tasks, edges, statuses);
  }

  async overview(ctx: ProjectsRequestContext, projectIdOrKey: string): Promise<ProjectOverviewResponse> {
    const project = await this.loadForRead(ctx, projectIdOrKey);
    const since = new Date(Date.now() - VELOCITY_WINDOW_DAYS * 86_400_000);
    const [specCounts, taskCounts, doneRecently, avgDays, epics] = await Promise.all([
      this.repository.specCountsByStatus(ctx.tenantId, project.id),
      this.repository.taskCountsByStatus(ctx.tenantId, project.id),
      this.repository.specsDoneSince(ctx.tenantId, project.id, since),
      this.repository.avgApprovedToDoneDays(ctx.tenantId, project.id),
      this.repository.epicsOfProject(ctx.tenantId, project.id),
    ]);
    const statusesByEpic = await this.epicsRepository.specStatusesByEpic(this.prisma, ctx.tenantId, epics.map((e) => e.id));

    const specsByStatus = countsOf(Object.values(SpecStatus), specCounts);
    const specsTotal = Object.values(specsByStatus).reduce((sum, n) => sum + n, 0);
    const considered = specsTotal - specsByStatus.cancelled;
    const tasksByStatus = countsOf(Object.values(TaskStatus), taskCounts);
    const tasksAll = Object.values(tasksByStatus).reduce((sum, n) => sum + n, 0);
    return {
      specs_count: considered,
      specs_cancelled: specsByStatus.cancelled,
      specs_total: specsTotal,
      specs_done: specsByStatus.done,
      specs_by_status: specsByStatus,
      specs_done_percent: considered > 0 ? Math.round((specsByStatus.done * 100) / considered) : 0,
      tasks_total: tasksAll - tasksByStatus.cancelled,
      tasks_done: tasksByStatus.done,
      velocity_specs_per_week: round1(doneRecently / (VELOCITY_WINDOW_DAYS / 7)),
      avg_approved_to_done_days: avgDays === null ? null : round1(avgDays),
      tasks_by_status: tasksByStatus,
      epics: epics.map((epic) => ({
        id: epic.id,
        key: epic.key,
        title: epic.title,
        status: epic.status,
        progress: computeEpicProgress(statusesByEpic.get(epic.id) ?? []),
      })),
    };
  }

  /** BR-03 / D-18: membership in the project's team or projects:manage, else PROJECT_NOT_FOUND. */
  private async loadForRead(ctx: ProjectsRequestContext, projectIdOrKey: string) {
    const project = await this.access.loadProjectOrFail(null, ctx.tenantId, projectIdOrKey);
    await this.access.assertCanRead(ctx, project, { entity: "project", idOrKey: projectIdOrKey });
    return project;
  }
}
