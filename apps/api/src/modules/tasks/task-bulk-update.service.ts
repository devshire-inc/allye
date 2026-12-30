import { HttpException, Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../../database/prisma.service.js";
import { ProjectAccessService } from "../projects/shared/project-access.service.js";
import { ProjectsRequestContext } from "../projects/shared/projects-request-context.js";
import { domainError } from "../projects/shared/projects-errors.js";
import { TasksRepository } from "./infrastructure/tasks.repository.js";
import { TaskAction } from "./domain/task-state-machine.js";
import { TasksService } from "./tasks.service.js";
import { TaskTransitionsService } from "./task-transitions.service.js";
import { TaskDetailResponse } from "./tasks.mappers.js";
import { BULK_UPDATE_MAX, BulkUpdateTasksDto } from "./dto/bulk-update-tasks.dto.js";

export interface BulkUpdateError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/** One entry per distinct requested task, in request order. `ref` is the value sent in `task_ids`. */
export type BulkUpdateResult =
  | { ref: string; id: string; key: string; ok: true; task: TaskDetailResponse }
  | { ref: string; id: string | null; key: string | null; ok: false; error: BulkUpdateError };

export interface BulkUpdateResponse {
  results: BulkUpdateResult[];
}

/** HttpException / ProjectsDomainError → `{ code, message, details? }`. */
export function toBulkError(error: unknown): BulkUpdateError {
  if (error instanceof HttpException) {
    const body = error.getResponse();
    if (body && typeof body === "object" && typeof (body as BulkUpdateError).code === "string") {
      const { code, message, details } = body as BulkUpdateError;
      return details === undefined ? { code, message: String(message) } : { code, message: String(message), details };
    }
    return { code: `HTTP_${error.getStatus()}`, message: typeof body === "string" ? body : error.message };
  }
  return { code: "INTERNAL_ERROR", message: "unexpected error while updating this task" };
}

/**
 * `POST /tasks/bulk-update` (API plan §6.4): applies `set` (assignee/priority) or one transition to
 * up to 100 tasks of one project. NOT all-or-nothing: each task goes through the single-task path
 * (PATCH /tasks/:id or POST /tasks/:id/<action>) with its own transaction, guards, activity events
 * (metadata.source) and SSE; a failure only marks that task's result. Request-level checks (shape,
 * same project, write permission, archived project, assignee in the team) fail the whole request.
 */
@Injectable()
export class TaskBulkUpdateService {
  private readonly logger = new Logger(TaskBulkUpdateService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: TasksRepository,
    private readonly access: ProjectAccessService,
    private readonly tasks: TasksService,
    private readonly transitions: TaskTransitionsService,
  ) {}

  async bulkUpdate(ctx: ProjectsRequestContext, dto: BulkUpdateTasksDto): Promise<BulkUpdateResponse> {
    const refs = this.validate(dto);
    const found = await this.visibleTasks(ctx, await this.repository.findManyByIdsOrKeys(this.prisma, ctx.tenantId, refs));
    const byRef = new Map<string, (typeof found)[number]>();
    for (const task of found) {
      byRef.set(task.id.toLowerCase(), task);
      byRef.set(task.key.toUpperCase(), task);
    }
    const lookup = (ref: string) => byRef.get(ref.toLowerCase()) ?? byRef.get(ref.toUpperCase());

    const projectIds = [...new Set(found.map((t) => t.project_id))];
    if (projectIds.length > 1) {
      throw domainError("BULK_INVALID", "task_ids must all belong to the same project", {
        task_keys: found.map((t) => t.key),
        project_ids: projectIds,
      });
    }
    if (projectIds.length === 1) {
      const project = await this.access.loadProjectOrFail(null, ctx.tenantId, projectIds[0]);
      await this.access.assertCanWrite(ctx, project, { entity: "task", idOrKey: found[0].key });
      this.access.assertNotArchived(project);
      const assigneeId = dto.set?.assignee_id;
      if (assigneeId) await this.tasks.assertTeamMembersOf(project.team_id, [assigneeId.toLowerCase()]);
    }

    const results: BulkUpdateResult[] = [];
    const seen = new Set<string>();
    for (const ref of refs) {
      const task = lookup(ref);
      if (!task) {
        results.push({
          ref,
          id: null,
          key: null,
          ok: false,
          error: { code: "TASK_NOT_FOUND", message: `task ${ref} not found`, details: { id: ref } },
        });
        continue;
      }
      if (seen.has(task.id)) continue;
      seen.add(task.id);
      try {
        const detail = dto.transition
          ? (await this.transition(ctx, task.id, dto.transition)).task
          : await this.tasks.update(ctx, task.id, dto.set ?? {});
        results.push({ ref, id: task.id, key: task.key, ok: true, task: detail });
      } catch (error) {
        if (!(error instanceof HttpException)) this.logger.error(`bulk-update of ${task.key} failed`, error as Error);
        results.push({ ref, id: task.id, key: task.key, ok: false, error: toBulkError(error) });
      }
    }
    return { results };
  }

  /**
   * BR-01 / D-24: tasks of a project the caller cannot see (not a member of its team, no
   * projects:manage) are dropped, so they come back exactly like a missing ref (TASK_NOT_FOUND
   * result) and never reveal their project.
   */
  private async visibleTasks<T extends { key: string; project_id: string }>(ctx: ProjectsRequestContext, found: T[]): Promise<T[]> {
    const hidden = new Set<string>();
    for (const projectId of new Set(found.map((t) => t.project_id))) {
      const project = await this.access.loadProjectOrFail(null, ctx.tenantId, projectId);
      try {
        await this.access.assertCanRead(ctx, project, { entity: "task", idOrKey: projectId });
      } catch (error) {
        if (error instanceof HttpException && error.getStatus() === 404) hidden.add(projectId);
        else throw error;
      }
    }
    return hidden.size ? found.filter((t) => !hidden.has(t.project_id)) : found;
  }

  /** 422 BULK_INVALID unless exactly one of set/transition, a non-empty set and 1..100 task refs. Returns unique refs. */
  private validate(dto: BulkUpdateTasksDto): string[] {
    const hasSet = dto.set !== undefined;
    const hasTransition = dto.transition !== undefined;
    if (hasSet === hasTransition) {
      throw domainError("BULK_INVALID", "send exactly one of `set` or `transition`", {
        set: hasSet,
        transition: hasTransition,
      });
    }
    if (hasSet && dto.set!.assignee_id === undefined && dto.set!.priority === undefined) {
      throw domainError("BULK_INVALID", "`set` must contain assignee_id and/or priority", { fields: ["assignee_id", "priority"] });
    }
    const seen = new Set<string>();
    const refs: string[] = [];
    for (const raw of dto.task_ids) {
      const ref = raw.trim();
      if (!ref || seen.has(ref.toUpperCase())) continue;
      seen.add(ref.toUpperCase());
      refs.push(ref);
    }
    if (refs.length < 1 || refs.length > BULK_UPDATE_MAX) {
      throw domainError("BULK_INVALID", `task_ids must contain between 1 and ${BULK_UPDATE_MAX} distinct tasks (got ${refs.length})`, {
        count: refs.length,
        max: BULK_UPDATE_MAX,
      });
    }
    return refs;
  }

  private transition(ctx: ProjectsRequestContext, taskId: string, action: TaskAction) {
    switch (action) {
      case "start":
        return this.transitions.start(ctx, taskId);
      case "stop":
        return this.transitions.stop(ctx, taskId);
      case "submit":
        return this.transitions.submit(ctx, taskId);
      case "request-changes":
        return this.transitions.requestChanges(ctx, taskId);
      case "complete":
        return this.transitions.complete(ctx, taskId);
      case "cancel":
        return this.transitions.cancel(ctx, taskId);
      case "reopen":
        return this.transitions.reopen(ctx, taskId);
    }
  }
}
