import { Inject, Injectable, Optional } from "@nestjs/common";
import { EventsService } from "../../events/events.service.js";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { ProjectsRequestContext } from "./projects-request-context.js";
import { RecordedActivityBatch } from "./project-activity.recorder.js";

/** SSE event names of the Projects module (API plan §6.6). The Web registers exactly these. */
export const PROJECTS_SSE_EVENTS = [
  "project.created",
  "project.updated",
  "project.archived",
  "project.unarchived",
  "project_app.changed",
  "epic.created",
  "epic.updated",
  "epic.status_changed",
  "spec.created",
  "spec.updated",
  "spec.version_created",
  "spec.status_changed",
  "spec.approval_changed",
  "task.created",
  "task.bulk_created",
  "task.updated",
  "task.status_changed",
  "task.dependencies_changed",
] as const;

export type ProjectsSseEventType = (typeof PROJECTS_SSE_EVENTS)[number];

/** Common payload: `{ id, key, project_id, epic_id?, spec_id?, from?, to?, action?, automatic?, user_id, source }`. */
export interface ProjectsSsePayload {
  id: string;
  key?: string;
  project_id: string;
  epic_id?: string | null;
  spec_id?: string | null;
  from?: string;
  to?: string;
  action?: string;
  automatic?: boolean;
  [extra: string]: unknown;
}

/** Injection token of the optional task-progress notifier (ALY-202.7, D-06). Defined here so Projects never imports Live. */
export const TASK_PROGRESS_NOTIFIER = Symbol("TASK_PROGRESS_NOTIFIER");

/** Ids come from the publisher's own trusted call after commit, never from client input. */
export interface TaskProgressNotification {
  tenantId: string;
  specId: string;
  taskKey: string;
  from: string;
  to: string;
}

export interface TaskProgressNotifier {
  onTaskStatusChanged(notification: TaskProgressNotification): void | Promise<void>;
}

/**
 * Emits Projects SSE events on the project's team channel. Call only AFTER the transaction commits.
 * Fire-and-forget: failures are logged and never fail the request.
 */
@Injectable()
export class ProjectEventsPublisher {
  private notifierFailures = 0;

  constructor(
    private readonly events: EventsService,
    @Optional() @Inject(TASK_PROGRESS_NOTIFIER) private readonly progress?: TaskProgressNotifier,
  ) {}

  publish(
    ctx: ProjectsRequestContext,
    teamId: string,
    type: ProjectsSseEventType,
    payload: ProjectsSsePayload,
  ): void {
    this.emit(ctx.tenantId, teamId, type, { ...payload, user_id: ctx.userId, source: ctx.source });
    if (type === "task.status_changed") this.notifyProgress(ctx.tenantId, payload);
  }

  /** Fire-and-forget: never blocks or fails the transition; failures are swallowed and counted (counts only). */
  private notifyProgress(tenantId: string, payload: ProjectsSsePayload): void {
    const notifier = this.progress;
    const { spec_id: specId, key, from, to } = payload;
    if (!notifier || typeof specId !== "string" || typeof key !== "string" || typeof from !== "string" || typeof to !== "string") return;
    const failed = (): void => {
      this.notifierFailures++;
      try {
        LoggerService.logError("Task progress notifier failed", { data: { failures: this.notifierFailures } });
      } catch {
        // a throwing logger must never fail the transition or leave an unhandled rejection
      }
    };
    try {
      void Promise.resolve(notifier.onTaskStatusChanged({ tenantId, specId, taskKey: key, from, to })).catch(failed);
    } catch {
      failed();
    }
  }

  /** Same shape as ActivityEventsService.recordChanges' "activity-event.created". */
  publishActivity(ctx: ProjectsRequestContext, teamId: string, batch: RecordedActivityBatch | null): void {
    if (!batch) return;
    this.emit(ctx.tenantId, teamId, "activity-event.created", {
      entity_type: batch.entityType,
      entity_id: batch.entityId,
      batch_id: batch.batchId,
      changes_count: batch.count,
      user_id: ctx.userId,
    });
  }

  private emit(tenantId: string, teamId: string, type: string, payload: Record<string, unknown>): void {
    try {
      this.events.emitEvent(tenantId, teamId, type, payload).catch((error: unknown) => {
        LoggerService.logError("Failed to emit Projects SSE event", {
          error: { message: (error as Error)?.message ?? String(error) },
          data: { type, teamId },
        });
      });
    } catch (error) {
      LoggerService.logError("Failed to emit Projects SSE event", {
        error: { message: (error as Error)?.message ?? String(error) },
        data: { type, teamId },
      });
    }
  }
}
