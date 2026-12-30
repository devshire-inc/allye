import { Injectable } from "@nestjs/common";
import { randomUUID } from "crypto";
import { ActivityEntityType, ActivityEventType, Prisma } from "@prisma/client";
import { LoggerService } from "../../common/logging/logger.service.js";
import { EventsService } from "../events/events.service.js";
import {
  ActivityEventsRepository,
  ActivityItemSummary,
  RECENT_ACTIVITY_ENTITY_TYPES,
  RecentActivityEntityType,
} from "./infrastructure/activity-events.repository.js";
import { ActivityEventFilterDto } from "./dto/activity-event-filter.dto.js";
import { READABLE_ACTIVITY_ENTITY_TYPES } from "./domain/activity-entity-types.js";
import { validationFailed } from "../../common/http/api-error.js";
import { isProjectTarget, ProjectAccessService } from "../projects/shared/project-access.service.js";
import { ProjectsRequestContext } from "../projects/shared/projects-request-context.js";

export interface RecentTeamActivityDto {
  id: string;
  created_at: Date;
  event_type: ActivityEventType;
  user: { id: string; name: string } | null;
  item: {
    id: string;
    key: string;
    title: string;
    /** epic | spec | task */
    item_type: RecentActivityEntityType;
    status: string;
    /** Kept for existing clients: same value as `status` ("done" marks completion). */
    status_category: string | null;
    project_id: string;
    project_key: string;
  } | null;
}

interface RecordCreatedParams {
  tenantId: string;
  teamId: string;
  entityType: ActivityEntityType;
  entityId: string;
  userId: string;
  metadata?: Record<string, any>;
}

interface DetectedChange {
  event_type: ActivityEventType;
  field?: string;
  old_value?: string | null;
  new_value?: string | null;
  metadata?: Record<string, any>;
}

interface RecordChangesParams {
  tenantId: string;
  teamId: string;
  entityType: ActivityEntityType;
  entityId: string;
  userId: string;
  changes: DetectedChange[];
}

interface RecordDeletedParams {
  tenantId: string;
  teamId: string;
  entityType: ActivityEntityType;
  entityId: string;
  userId: string;
  metadata?: Record<string, any>;
}

/** Comment-related event types */
const COMMENT_EVENT_TYPES: ActivityEventType[] = [
  ActivityEventType.comment_added,
  ActivityEventType.comment_updated,
  ActivityEventType.comment_deleted,
];

@Injectable()
export class ActivityEventsService {
  constructor(
    private readonly repository: ActivityEventsRepository,
    private readonly eventsService: EventsService,
    private readonly access: ProjectAccessService,
  ) {}

  /**
   * Get activity events for an entity with optional convenience filter
   */
  async getActivity(filter: ActivityEventFilterDto, ctx: ProjectsRequestContext) {
    const tenantId = ctx.tenantId;
    // ALY-62 AC-12: only readable types (no legacy `document`), before any read. Same 400 shape as the
    // global ValidationPipe; the caller's value is never echoed, only the allowed types.
    if (!(READABLE_ACTIVITY_ENTITY_TYPES as readonly string[]).includes(filter.entity_type)) {
      throw validationFailed([
        {
          field: "entity_type",
          constraints: ["isIn"],
          messages: [`entity_type must be one of the following values: ${READABLE_ACTIVITY_ENTITY_TYPES.join(", ")}`],
        },
      ]);
    }
    // ALY-15 BR-03 / AC-05: a project target's history needs read access to its project
    // (non-member → the target's 404). Flag off: no membership check, but a target that is gone or closed is still
    // its 404 (ALY-361 BR-02, D-08).
    if (isProjectTarget(filter.entity_type)) {
      const project = await this.access.resolveTargetProject(ctx, filter.entity_type, filter.entity_id);
      await this.access.assertCanRead(ctx, project, { entity: filter.entity_type, idOrKey: filter.entity_id });
    }
    let eventTypes: ActivityEventType[] | undefined = filter.event_types;

    // Map convenience filter to event_types
    if (filter.filter === "comments") {
      eventTypes = COMMENT_EVENT_TYPES;
    } else if (filter.filter === "changes") {
      eventTypes = Object.values(ActivityEventType).filter(
        (t) => !COMMENT_EVENT_TYPES.includes(t),
      );
    }
    // 'all' or undefined -> no filter on event types

    return this.repository.findByEntity(
      filter.entity_type,
      filter.entity_id,
      tenantId,
      {
        eventTypes,
        limit: filter.limit ?? 50,
        offset: filter.offset ?? 0,
      },
    );
  }

  /**
   * Get the most recent team-wide Projects activity (epics, specs, tasks), enriched with
   * the item's key, title, status and project key for display.
   */
  async getRecentTeamActivity(
    teamId: string,
    tenantId: string,
    limit: number,
    callerTeamIds: string[],
  ): Promise<RecentTeamActivityDto[]> {
    // ALY-15 AC-07: another team's activity is an empty list.
    if (!callerTeamIds.includes(teamId)) return [];
    const events = await this.repository.findRecentByTeam(teamId, tenantId, {
      limit,
    });

    const ids = Object.fromEntries(
      RECENT_ACTIVITY_ENTITY_TYPES.map((type) => [
        type,
        [
          ...new Set(
            events
              .filter((event) => event.entity_type === type)
              .map((event) => event.entity_id),
          ),
        ],
      ]),
    ) as Record<RecentActivityEntityType, string[]>;

    const hasIds = RECENT_ACTIVITY_ENTITY_TYPES.some((type) => ids[type].length > 0);
    const summaries = hasIds
      ? await this.repository.findItemSummaries(tenantId, ids)
      : { epic: [], spec: [], task: [] };

    const itemMap = new Map<string, ActivityItemSummary>();
    for (const type of RECENT_ACTIVITY_ENTITY_TYPES) {
      for (const item of summaries[type]) {
        itemMap.set(`${type}:${item.id}`, item);
      }
    }

    return events.map((event) => {
      const item = itemMap.get(`${event.entity_type}:${event.entity_id}`);
      return {
        id: event.id,
        created_at: event.created_at,
        event_type: event.event_type,
        user: event.user ? { id: event.user.id, name: event.user.name } : null,
        item: item
          ? {
              id: item.id,
              key: item.key,
              title: item.title,
              item_type: event.entity_type as RecentActivityEntityType,
              status: item.status,
              status_category: item.status,
              project_id: item.project.id,
              project_key: item.project.key,
            }
          : null,
      };
    });
  }

  /**
   * Record that an entity was created
   */
  async recordCreated(params: RecordCreatedParams): Promise<void> {
    try {
      await this.repository.create({
        entity_type: params.entityType,
        entity_id: params.entityId,
        event_type: ActivityEventType.created,
        metadata: params.metadata ?? Prisma.JsonNull,
        tenant: { connect: { id: params.tenantId } },
        team: { connect: { id: params.teamId } },
        user: { connect: { id: params.userId } },
      });

      // Fire-and-forget SSE emit
      this.eventsService
        .emitEvent(params.tenantId, params.teamId, "activity-event.created", {
          entity_type: params.entityType,
          entity_id: params.entityId,
          event_type: ActivityEventType.created,
          user_id: params.userId,
        })
        .catch(() => {});
    } catch (error) {
      LoggerService.logError("Failed to record activity event (created)", {
        error: { message: (error as Error).message },
        data: { entityId: params.entityId, entityType: params.entityType },
      });
    }
  }

  /**
   * Record multiple field changes for an entity in a single batch
   */
  async recordChanges(params: RecordChangesParams): Promise<void> {
    if (params.changes.length === 0) {
      return;
    }

    try {
      const batchId = randomUUID();

      const events: Prisma.ActivityEventCreateManyInput[] = params.changes.map(
        (change) => ({
          tenant_id: params.tenantId,
          team_id: params.teamId,
          entity_type: params.entityType,
          entity_id: params.entityId,
          user_id: params.userId,
          event_type: change.event_type,
          batch_id: batchId,
          field: change.field,
          old_value: change.old_value,
          new_value: change.new_value,
          metadata: change.metadata ?? Prisma.JsonNull,
        }),
      );

      await this.repository.createMany(events);

      // Fire-and-forget SSE emit
      this.eventsService
        .emitEvent(params.tenantId, params.teamId, "activity-event.created", {
          entity_type: params.entityType,
          entity_id: params.entityId,
          batch_id: batchId,
          changes_count: params.changes.length,
          user_id: params.userId,
        })
        .catch(() => {});
    } catch (error) {
      LoggerService.logError("Failed to record activity events (changes)", {
        error: { message: (error as Error).message },
        data: {
          entityId: params.entityId,
          entityType: params.entityType,
          changesCount: params.changes.length,
        },
      });
    }
  }

  /**
   * Record that an entity was deleted
   */
  async recordDeleted(params: RecordDeletedParams): Promise<void> {
    try {
      await this.repository.create({
        entity_type: params.entityType,
        entity_id: params.entityId,
        event_type: ActivityEventType.deleted,
        metadata: params.metadata ?? Prisma.JsonNull,
        tenant: { connect: { id: params.tenantId } },
        team: { connect: { id: params.teamId } },
        user: { connect: { id: params.userId } },
      });

      // Fire-and-forget SSE emit
      this.eventsService
        .emitEvent(params.tenantId, params.teamId, "activity-event.created", {
          entity_type: params.entityType,
          entity_id: params.entityId,
          event_type: ActivityEventType.deleted,
          user_id: params.userId,
        })
        .catch(() => {});
    } catch (error) {
      LoggerService.logError("Failed to record activity event (deleted)", {
        error: { message: (error as Error).message },
        data: { entityId: params.entityId, entityType: params.entityType },
      });
    }
  }
}
