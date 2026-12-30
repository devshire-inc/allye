import { Injectable } from "@nestjs/common";
import { randomUUID } from "crypto";
import { ActivityEntityType, ActivityEventType, Prisma } from "@prisma/client";
import { ProjectsSource } from "./projects-request-context.js";

export interface ProjectActivityChange {
  event_type: ActivityEventType;
  field?: string;
  old_value?: string | null;
  new_value?: string | null;
  metadata?: Record<string, unknown>;
}

export interface ProjectActivityBase {
  tenantId: string;
  teamId: string;
  userId: string;
  entityType: ActivityEntityType;
  entityId: string;
  source: ProjectsSource;
}

export interface RecordedActivityBatch {
  batchId: string;
  entityType: ActivityEntityType;
  entityId: string;
  count: number;
}

/**
 * Writes ActivityEvents INSIDE the caller's transaction (ActivityEventsService has no tx support).
 * Every event carries metadata.source. The SSE "activity-event.created" is emitted by the caller
 * after commit (ProjectEventsPublisher.publishActivity).
 */
@Injectable()
export class ProjectActivityRecorder {
  async recordInTx(
    tx: Prisma.TransactionClient,
    base: ProjectActivityBase,
    changes: ProjectActivityChange[],
  ): Promise<RecordedActivityBatch | null> {
    if (changes.length === 0) return null;
    const batchId = randomUUID();
    await tx.activityEvent.createMany({
      data: changes.map((change) => ({
        tenant_id: base.tenantId,
        team_id: base.teamId,
        entity_type: base.entityType,
        entity_id: base.entityId,
        user_id: base.userId,
        event_type: change.event_type,
        batch_id: batchId,
        field: change.field,
        old_value: change.old_value ?? null,
        new_value: change.new_value ?? null,
        metadata: { ...(change.metadata ?? {}), source: base.source } as Prisma.InputJsonValue,
      })),
    });
    return { batchId, entityType: base.entityType, entityId: base.entityId, count: changes.length };
  }
}
