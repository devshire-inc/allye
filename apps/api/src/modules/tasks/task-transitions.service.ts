import { Injectable } from "@nestjs/common";
import { ActivityEventType, Prisma, TaskStatus } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import { ProjectActivityChange, ProjectActivityRecorder } from "../projects/shared/project-activity.recorder.js";
import { ProjectEventsPublisher } from "../projects/shared/project-events.publisher.js";
import { ProjectsRequestContext } from "../projects/shared/projects-request-context.js";
import { SpecsRepository } from "../specs/infrastructure/specs.repository.js";
import { SpecProgressRecalculator } from "../specs/spec-progress.recalculator.js";
import { SpecInsightsService } from "../specs/spec-insights.service.js";
import { specWarnings } from "../specs/specs.mappers.js";
import { TasksRepository } from "./infrastructure/tasks.repository.js";
import { assertTaskTransition, TaskAction } from "./domain/task-state-machine.js";
import { TaskPostCommit, TasksService } from "./tasks.service.js";
import { TaskTransitionResponse } from "./tasks.mappers.js";
import { TaskTransitionDto } from "./dto/task-transition.dto.js";

/**
 * Task transitions (design §7.2): start, stop, submit, request-changes, complete, cancel, reopen.
 * Any team member with projects:update can run any of them (D-14). Each one runs in a single
 * transaction with the module's lock order (epic → spec → task), records activity with `source`
 * and recalculates the spec (approved → in_progress → done, done → in_progress) and its epic.
 * SSE goes out after commit; coverage only adds `warnings.uncovered_acs` (D-29).
 */
@Injectable()
export class TaskTransitionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: TasksRepository,
    private readonly specsRepository: SpecsRepository,
    private readonly activity: ProjectActivityRecorder,
    private readonly events: ProjectEventsPublisher,
    private readonly progress: SpecProgressRecalculator,
    private readonly insights: SpecInsightsService,
    private readonly tasks: TasksService,
  ) {}

  /** todo → in_progress: spec approved|in_progress, dependencies done/cancelled; assigns the caller if unassigned (D-30). */
  start(ctx: ProjectsRequestContext, idOrKey: string, dto: TaskTransitionDto = {}) {
    return this.run(ctx, idOrKey, "start", dto);
  }

  /** in_progress → todo. */
  stop(ctx: ProjectsRequestContext, idOrKey: string, dto: TaskTransitionDto = {}) {
    return this.run(ctx, idOrKey, "stop", dto);
  }

  /** in_progress → in_review. */
  submit(ctx: ProjectsRequestContext, idOrKey: string, dto: TaskTransitionDto = {}) {
    return this.run(ctx, idOrKey, "submit", dto);
  }

  /** in_review → in_progress. */
  requestChanges(ctx: ProjectsRequestContext, idOrKey: string, dto: TaskTransitionDto = {}) {
    return this.run(ctx, idOrKey, "request-changes", dto);
  }

  /** in_review → done (no shortcut from in_progress, D-19). */
  complete(ctx: ProjectsRequestContext, idOrKey: string, dto: TaskTransitionDto = {}) {
    return this.run(ctx, idOrKey, "complete", dto);
  }

  /** todo|in_progress|in_review → cancelled. */
  cancel(ctx: ProjectsRequestContext, idOrKey: string, dto: TaskTransitionDto = {}) {
    return this.run(ctx, idOrKey, "cancel", dto);
  }

  /** done → in_progress (reopens a done spec); cancelled → todo (D-18). */
  reopen(ctx: ProjectsRequestContext, idOrKey: string, dto: TaskTransitionDto = {}) {
    return this.run(ctx, idOrKey, "reopen", dto);
  }

  private async run(
    ctx: ProjectsRequestContext,
    idOrKey: string,
    action: TaskAction,
    dto: TaskTransitionDto,
  ): Promise<TaskTransitionResponse> {
    const loaded = await this.tasks.loadForWrite(ctx, idOrKey);
    const post: TaskPostCommit = { batches: [], recalc: {} };

    const { task, to } = await this.prisma.$transaction(async (tx) => {
      // Lock order: epic → spec → task.
      await this.specsRepository.lockSpecChain(tx, loaded.spec_id);
      await this.repository.lockTask(tx, loaded.id);
      const task = await this.tasks.loadOrFail(ctx, loaded.id, tx);
      const dependencies = action === "start" ? await this.repository.dependenciesOf(tx, task.id) : [];
      const { to } = assertTaskTransition(task, action, { spec: task.spec, dependencies });

      const now = new Date();
      const data: Prisma.TaskUncheckedUpdateInput = { status: to };
      const changes: ProjectActivityChange[] = [
        {
          event_type: ActivityEventType.status_changed,
          field: "status",
          old_value: task.status,
          new_value: to,
          metadata: { action, ...(dto.comment ? { comment: dto.comment } : {}) },
        },
      ];
      if (action === "start") {
        if (!task.started_at) data.started_at = now;
        if (!task.assignee_id) {
          data.assignee_id = ctx.userId;
          changes.push({
            event_type: ActivityEventType.assignment_changed,
            field: "assignee_id",
            old_value: null,
            new_value: ctx.userId,
            metadata: { automatic: true, action },
          });
        }
      }
      if (to === TaskStatus.done) data.completed_at = now;
      if (action === "reopen") data.completed_at = null;

      await this.repository.update(tx, task.id, data);
      post.batches.push(await this.activity.recordInTx(tx, this.tasks.activityBase(ctx, task.project.team_id, task.id), changes));
      post.recalc = await this.progress.recalcFromTasks(tx, task.spec_id, ctx, { task_key: task.key, action });
      return { task, to };
    });

    const teamId = task.project.team_id;
    this.events.publish(ctx, teamId, "task.status_changed", {
      id: task.id,
      key: task.key,
      project_id: task.project_id,
      epic_id: task.spec.epic_id,
      spec_id: task.spec_id,
      from: task.status,
      to,
      action,
    });
    this.tasks.publishPostCommit(ctx, teamId, post);

    const resolves = action === "complete" || action === "cancel";
    const [detail, uncovered, unblocked] = await Promise.all([
      this.tasks.detail(ctx, task.id),
      this.insights.uncoveredAcKeys(null, ctx.tenantId, task.spec_id),
      resolves ? this.repository.readyDependentsOf(this.prisma, ctx.tenantId, task.id) : Promise.resolve(null),
    ]);
    const { spec, epic } = post.recalc;
    return {
      task: detail,
      transition: { action, from: task.status, to },
      ...(spec ? { spec_transition: { key: spec.key, from: spec.from, to: spec.to } } : {}),
      ...(epic?.changed && epic.key && epic.from && epic.to
        ? { epic_transition: { key: epic.key, from: epic.from, to: epic.to } }
        : {}),
      warnings: specWarnings(task.spec.status, uncovered),
      ...(unblocked ? { unblocked: unblocked.map((t) => ({ id: t.id, key: t.key, title: t.title })) } : {}),
    };
  }
}
