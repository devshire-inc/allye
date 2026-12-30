import { Injectable } from "@nestjs/common";
import { ActivityEventType, Prisma, SpecStatus } from "@prisma/client";
import { ProjectActivityRecorder, RecordedActivityBatch } from "../projects/shared/project-activity.recorder.js";
import { ProjectEventsPublisher } from "../projects/shared/project-events.publisher.js";
import { ProjectsRequestContext } from "../projects/shared/projects-request-context.js";
import { EpicRecalcResult, EpicStatusRecalculator } from "../epics/epic-status.recalculator.js";
import { SpecsRepository } from "./infrastructure/specs.repository.js";
import { resolveAutoStatusFromTasks } from "./domain/spec-state-machine.js";
import { SpecsService } from "./specs.service.js";

export interface SpecRecalcResult {
  spec?: { id: string; key: string; project_id: string; epic_id: string | null; team_id: string; from: SpecStatus; to: SpecStatus };
  epic?: EpicRecalcResult;
  batch?: RecordedActivityBatch | null;
}

/** What triggered the recalculation (recorded in activity metadata). */
export interface SpecRecalcTrigger {
  task_key?: string;
  action?: string;
}

/**
 * Internal hook for phase F3 (tasks): applies the automatic spec transitions driven by task
 * statuses — approved → in_progress when the first task starts, in_progress → done when every
 * non-cancelled task is done, done → in_progress when a task reopens — and cascades to the epic.
 *
 * Contract: the caller runs inside a transaction and has already locked epic → spec
 * (`SpecsRepository.lockSpecChain`) before locking tasks. Call `publish` after commit.
 */
@Injectable()
export class SpecProgressRecalculator {
  constructor(
    private readonly repository: SpecsRepository,
    private readonly activity: ProjectActivityRecorder,
    private readonly events: ProjectEventsPublisher,
    private readonly epicRecalculator: EpicStatusRecalculator,
    private readonly specs: SpecsService,
  ) {}

  async recalcFromTasks(
    tx: Prisma.TransactionClient,
    specId: string,
    ctx: ProjectsRequestContext,
    trigger: SpecRecalcTrigger = {},
  ): Promise<SpecRecalcResult> {
    const spec = await this.specs.loadOrFail(ctx, specId, tx);
    const statuses = await this.repository.taskStatuses(tx, ctx.tenantId, spec.id);
    const next = resolveAutoStatusFromTasks(spec.status, statuses);
    if (next === spec.status) return {};

    const at = new Date();
    const data: Prisma.SpecUncheckedUpdateInput = { status: next };
    if (next === SpecStatus.in_progress && !spec.started_at) data.started_at = at;
    if (next === SpecStatus.done) {
      data.done_at = at;
      if (!spec.started_at) data.started_at = at;
    }
    if (spec.status === SpecStatus.done) data.done_at = null;
    await this.repository.update(tx, spec.id, data);

    const batch = await this.activity.recordInTx(tx, this.specs.activityBase(ctx, spec.project.team_id, spec.id), [
      {
        event_type: ActivityEventType.status_changed,
        field: "status",
        old_value: spec.status,
        new_value: next,
        metadata: { automatic: true, trigger: "task", ...trigger },
      },
    ]);
    const epic = spec.epic_id ? await this.epicRecalculator.recalc(tx, spec.epic_id, ctx) : undefined;
    return {
      spec: {
        id: spec.id,
        key: spec.key,
        project_id: spec.project_id,
        epic_id: spec.epic_id,
        team_id: spec.project.team_id,
        from: spec.status,
        to: next,
      },
      epic,
      batch,
    };
  }

  /** Emits `spec.status_changed` (+ epic and activity events). Call after commit. */
  publish(ctx: ProjectsRequestContext, result: SpecRecalcResult): void {
    if (!result.spec) return;
    const { spec } = result;
    this.events.publish(ctx, spec.team_id, "spec.status_changed", {
      id: spec.id,
      key: spec.key,
      project_id: spec.project_id,
      epic_id: spec.epic_id,
      spec_id: spec.id,
      from: spec.from,
      to: spec.to,
      automatic: true,
    });
    this.specs.publishPostCommit(ctx, spec.team_id, {
      batches: [result.batch ?? null],
      epics: result.epic ? [result.epic] : [],
    });
  }
}
