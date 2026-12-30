import { Injectable } from "@nestjs/common";
import { ActivityEntityType, ActivityEventType, EpicStatus, Prisma } from "@prisma/client";
import { EpicsRepository } from "./infrastructure/epics.repository.js";
import { computeEpicStatus } from "./domain/epic-status.js";
import { ProjectActivityRecorder, RecordedActivityBatch } from "../projects/shared/project-activity.recorder.js";
import { ProjectsRequestContext } from "../projects/shared/projects-request-context.js";

export interface EpicRecalcResult {
  changed: boolean;
  epicId: string;
  key?: string;
  projectId?: string;
  teamId?: string;
  from?: EpicStatus;
  to?: EpicStatus;
  batch?: RecordedActivityBatch | null;
}

/**
 * Recalculates an epic's cached status inside the caller's transaction (used whenever a spec of
 * the epic changes status or moves between epics). Locks the epic row first. The caller emits
 * `epic.status_changed` after commit when `changed` is true.
 */
@Injectable()
export class EpicStatusRecalculator {
  constructor(
    private readonly repository: EpicsRepository,
    private readonly activity: ProjectActivityRecorder,
  ) {}

  async recalc(tx: Prisma.TransactionClient, epicId: string, ctx: ProjectsRequestContext): Promise<EpicRecalcResult> {
    await this.repository.lock(tx, epicId);
    const epic = await this.repository.findById(tx, ctx.tenantId, epicId);
    if (!epic) return { changed: false, epicId };

    const statuses = (await this.repository.specStatusesByEpic(tx, ctx.tenantId, [epicId])).get(epicId) ?? [];
    const next = computeEpicStatus(epic.status, statuses);
    if (next === epic.status) {
      return { changed: false, epicId, key: epic.key, projectId: epic.project_id, teamId: epic.project.team_id };
    }

    await this.repository.update(tx, epicId, { status: next });
    const batch = await this.activity.recordInTx(
      tx,
      {
        tenantId: ctx.tenantId,
        teamId: epic.project.team_id,
        userId: ctx.userId,
        entityType: ActivityEntityType.epic,
        entityId: epicId,
        source: ctx.source,
      },
      [
        {
          event_type: ActivityEventType.status_changed,
          field: "status",
          old_value: epic.status,
          new_value: next,
          metadata: { automatic: true },
        },
      ],
    );
    return {
      changed: true,
      epicId,
      key: epic.key,
      projectId: epic.project_id,
      teamId: epic.project.team_id,
      from: epic.status,
      to: next,
      batch,
    };
  }
}
