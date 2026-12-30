import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../../database/prisma.service.js";
import { CreateSseEventDto, SseEventDto } from "../dto/sse-event.dto.js";
import { SseEvent } from "../interfaces/sse-event.interface.js";

@Injectable()
export class EventsRepository {
  constructor(private readonly db: PrismaService) {}

  /**
   * Create a new SSE event
   */
  async create(data: CreateSseEventDto & { expires_at: Date }): Promise<SseEvent> {
    return this.db.sseEvent.create({
      data: {
        tenant_id: data.tenant_id,
        team_id: data.team_id,
        event_type: data.event_type,
        payload: data.payload || {},
        expires_at: data.expires_at,
      },
    });
  }

  /**
   * Find events by tenant and team, optionally filtering by event type
   */
  async findByTenantAndTeam(
    tenant_id: string,
    team_id: string,
    event_type?: string,
    limit: number = 100,
  ): Promise<SseEvent[]> {
    return this.db.sseEvent.findMany({
      where: {
        tenant_id,
        team_id,
        ...(event_type && { event_type }),
        expires_at: {
          gt: new Date(),
        },
      },
      orderBy: {
        created_at: "desc",
      },
      take: limit,
    });
  }

  /**
   * Find events after a specific timestamp
   */
  async findAfter(
    tenant_id: string,
    team_id: string,
    since: Date,
    limit: number = 100,
  ): Promise<SseEvent[]> {
    return this.db.sseEvent.findMany({
      where: {
        tenant_id,
        team_id,
        created_at: {
          gt: since,
        },
        expires_at: {
          gt: new Date(),
        },
      },
      orderBy: {
        created_at: "asc",
      },
      take: limit,
    });
  }

  /**
   * Clean up expired events
   */
  async deleteExpiredEvents(): Promise<number> {
    const result = await this.db.sseEvent.deleteMany({
      where: {
        expires_at: {
          lt: new Date(),
        },
      },
    });
    return result.count;
  }

  /**
   * Get event count for a tenant/team
   */
  async getEventCount(tenant_id: string, team_id: string): Promise<number> {
    return this.db.sseEvent.count({
      where: {
        tenant_id,
        team_id,
        expires_at: {
          gt: new Date(),
        },
      },
    });
  }

  /**
   * Find a single event by ID and tenant
   */
  async findById(id: string, tenant_id: string): Promise<SseEvent | null> {
    return this.db.sseEvent.findFirst({
      where: {
        id,
        tenant_id,
      },
    });
  }
}
