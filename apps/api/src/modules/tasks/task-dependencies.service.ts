import { Injectable } from "@nestjs/common";
import { ActivityEventType } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import { ProjectsDbClient } from "../projects/shared/project-access.service.js";
import { ProjectActivityRecorder, RecordedActivityBatch } from "../projects/shared/project-activity.recorder.js";
import { ProjectEventsPublisher } from "../projects/shared/project-events.publisher.js";
import { ProjectsRequestContext } from "../projects/shared/projects-request-context.js";
import { domainError } from "../projects/shared/projects-errors.js";
import { TeamLabel, toTeamLabel } from "../projects/projects.mappers.js";
import { SpecsRepository } from "../specs/infrastructure/specs.repository.js";
import { TasksRepository, TaskWithContext } from "./infrastructure/tasks.repository.js";
import { wouldCreateCycle } from "./domain/task-graph.js";
import { TasksService } from "./tasks.service.js";
import { TaskRef, toTaskRef } from "./tasks.mappers.js";

/** `GET|POST /tasks/:id/dependencies` and `DELETE /tasks/:id/dependencies/:dependsOnTaskId`. */
export interface TaskDependencies {
  depends_on: TaskRef[];
  blocks: TaskRef[];
  /** Team of the task's project (ALY-24 AC-11); dependencies are same-project, so one label covers all. */
  team: TeamLabel;
}

const byKey = (list: TaskRef[]) => list.sort((a, b) => a.key.localeCompare(b.key, "en", { numeric: true }));

/**
 * Task→task dependency links. Same project only, no self-dependency and no cycles
 * (422 DEPENDENCY_CYCLE with the path in keys). Links are not task content, so — like spec links —
 * they can change on done/cancelled tasks; archived projects block them. POST and DELETE are
 * idempotent and return the updated lists.
 */
@Injectable()
export class TaskDependenciesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: TasksRepository,
    private readonly specsRepository: SpecsRepository,
    private readonly activity: ProjectActivityRecorder,
    private readonly events: ProjectEventsPublisher,
    private readonly tasks: TasksService,
  ) {}

  async list(ctx: ProjectsRequestContext, idOrKey: string): Promise<TaskDependencies> {
    const task = await this.tasks.loadForRead(ctx, idOrKey);
    return this.dependenciesOf(this.prisma, task);
  }

  async add(ctx: ProjectsRequestContext, idOrKey: string, dependsOnIdOrKey: string): Promise<TaskDependencies> {
    const task = await this.tasks.loadForWrite(ctx, idOrKey);
    const [target] = await this.tasks.resolveDependencyTargets(ctx, task.project_id, [dependsOnIdOrKey], task.key);

    let batch: RecordedActivityBatch | null = null;
    const added = await this.prisma.$transaction(async (tx) => {
      // Serializes graph changes of the project (cycle check + insert).
      await this.specsRepository.lockProjectGraph(tx, task.project_id);
      const edges = await this.repository.listProjectEdges(tx, task.project_id);
      if (edges.some((e) => e.from === task.id && e.to === target.id)) return 0;
      const cycle = wouldCreateCycle(edges, task.id, target.id);
      if (cycle) {
        const keys = await this.repository.taskKeysByIds(tx, cycle);
        const path = cycle.map((id) => keys.get(id) ?? id);
        throw domainError("DEPENDENCY_CYCLE", `dependency would create a cycle: ${path.join(" → ")}`, { path });
      }
      const count = await this.repository.addDependencies(tx, [{ task_id: task.id, depends_on_task_id: target.id }]);
      batch = await this.activity.recordInTx(tx, this.tasks.activityBase(ctx, task.project.team_id, task.id), [
        {
          event_type: ActivityEventType.dependency_added,
          field: "depends_on",
          new_value: target.key,
          metadata: { depends_on_task_id: target.id, depends_on_key: target.key },
        },
      ]);
      return count;
    });
    if (added) this.publish(ctx, task, "added", target, batch);
    return this.dependenciesOf(this.prisma, task);
  }

  async remove(ctx: ProjectsRequestContext, idOrKey: string, dependsOnIdOrKey: string): Promise<TaskDependencies> {
    const task = await this.tasks.loadForWrite(ctx, idOrKey);
    // BR-03: an unreadable target is reported like a missing one (TASK_NOT_FOUND with the caller's key).
    const target = await this.tasks.loadForRead(ctx, dependsOnIdOrKey);

    let batch: RecordedActivityBatch | null = null;
    const removed = await this.prisma.$transaction(async (tx) => {
      const count = await this.repository.removeDependency(tx, task.id, target.id);
      if (count > 0) {
        batch = await this.activity.recordInTx(tx, this.tasks.activityBase(ctx, task.project.team_id, task.id), [
          {
            event_type: ActivityEventType.dependency_removed,
            field: "depends_on",
            old_value: target.key,
            metadata: { depends_on_task_id: target.id, depends_on_key: target.key },
          },
        ]);
      }
      return count;
    });
    if (removed) this.publish(ctx, task, "removed", target, batch);
    return this.dependenciesOf(this.prisma, task);
  }

  private async dependenciesOf(client: ProjectsDbClient, task: TaskWithContext): Promise<TaskDependencies> {
    const deps = await this.repository.listDependencies(client, task.id);
    return {
      depends_on: byKey(deps.depends_on.map(toTaskRef)),
      blocks: byKey(deps.blocks.map(toTaskRef)),
      team: toTeamLabel(task.project.team),
    };
  }

  private publish(
    ctx: ProjectsRequestContext,
    task: TaskWithContext,
    action: "added" | "removed",
    target: { id: string; key: string },
    batch: RecordedActivityBatch | null,
  ): void {
    this.events.publish(ctx, task.project.team_id, "task.dependencies_changed", {
      id: task.id,
      key: task.key,
      project_id: task.project_id,
      epic_id: task.spec.epic_id,
      spec_id: task.spec_id,
      action,
      depends_on_task_id: target.id,
      depends_on_key: target.key,
    });
    this.events.publishActivity(ctx, task.project.team_id, batch);
  }
}
