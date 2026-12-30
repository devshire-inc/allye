import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../../database/prisma.service.js";
import { OPEN_PROJECT, OPEN_TEAM } from "../../../access/identity/open-team.js";
import {
  Prisma,
  ActivityEntityType,
  ActivityEventType,
  ActivityEvent,
} from "@prisma/client";

/** Entity types surfaced by the team-wide recent activity feed. */
export const RECENT_ACTIVITY_ENTITY_TYPES = [
  ActivityEntityType.epic,
  ActivityEntityType.spec,
  ActivityEntityType.task,
] as const;

export type RecentActivityEntityType = (typeof RECENT_ACTIVITY_ENTITY_TYPES)[number];

/** Display fields of an epic, spec or task referenced by an activity event. */
export interface ActivityItemSummary {
  id: string;
  key: string;
  title: string;
  status: string;
  project: { id: string; key: string };
}

export interface CreateActivityEventData {
  tenant_id: string;
  team_id: string;
  entity_type: ActivityEntityType;
  entity_id: string;
  user_id: string;
  event_type: ActivityEventType;
  batch_id?: string;
  field?: string;
  old_value?: string | null;
  new_value?: string | null;
  metadata?: Record<string, any>;
}

@Injectable()
export class ActivityEventsRepository {
  constructor(private readonly db: PrismaService) {}

  /**
   * Create a single activity event
   */
  async create(data: Prisma.ActivityEventCreateInput): Promise<ActivityEvent> {
    return this.db.activityEvent.create({ data });
  }

  /**
   * Batch insert multiple activity events
   */
  async createMany(data: Prisma.ActivityEventCreateManyInput[]) {
    return this.db.activityEvent.createMany({ data });
  }

  /**
   * Find activity events by entity with optional filters
   * Includes user (select: id, name, email)
   * Orders by created_at desc
   */
  async findByEntity(
    entityType: ActivityEntityType,
    entityId: string,
    tenantId: string,
    options?: {
      eventTypes?: ActivityEventType[];
      limit?: number;
      offset?: number;
    },
  ) {
    const where: Prisma.ActivityEventWhereInput = {
      entity_type: entityType,
      entity_id: entityId,
      tenant_id: tenantId,
    };

    if (options?.eventTypes && options.eventTypes.length > 0) {
      where.event_type = { in: options.eventTypes };
    }

    return this.db.activityEvent.findMany({
      where,
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
      orderBy: { created_at: "desc" },
      take: options?.limit ?? 50,
      skip: options?.offset ?? 0,
    });
  }

  /**
   * Find the most recent Projects activity events (epic, spec, task) for an open team
   * Includes user (select: id, name)
   * Orders by created_at desc
   */
  async findRecentByTeam(
    teamId: string,
    tenantId: string,
    options: { limit: number },
  ) {
    return this.db.activityEvent.findMany({
      where: {
        team_id: teamId,
        team: OPEN_TEAM,
        tenant_id: tenantId,
        entity_type: { in: [...RECENT_ACTIVITY_ENTITY_TYPES] },
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: { created_at: "desc" },
      take: options.limit,
    });
  }

  /**
   * Load display fields (key, title, status, project key) of the epics, specs and tasks
   * referenced by activity events, scoped to the tenant. An old event can carry an open team while its item is in a
   * closed project: that item is left out (ALY-361 AC-06).
   */
  async findItemSummaries(
    tenantId: string,
    ids: Record<RecentActivityEntityType, string[]>,
  ): Promise<Record<RecentActivityEntityType, ActivityItemSummary[]>> {
    const select = {
      id: true,
      key: true,
      title: true,
      status: true,
      project: { select: { id: true, key: true } },
    } as const;

    const [epics, specs, tasks] = await Promise.all([
      ids.epic.length > 0
        ? this.db.epic.findMany({ where: { id: { in: ids.epic }, tenant_id: tenantId, project: OPEN_PROJECT }, select })
        : [],
      ids.spec.length > 0
        ? this.db.spec.findMany({ where: { id: { in: ids.spec }, tenant_id: tenantId, project: OPEN_PROJECT }, select })
        : [],
      ids.task.length > 0
        ? this.db.task.findMany({ where: { id: { in: ids.task }, tenant_id: tenantId, project: OPEN_PROJECT }, select })
        : [],
    ]);

    return { epic: epics, spec: specs, task: tasks };
  }
}
