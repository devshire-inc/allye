import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../../database/prisma.service.js";
import {
  AuditLogData,
  AuditLogFilter,
  decodeAuditMetadata,
  encodeAuditMetadata,
} from "../types/audit.types.js";
import {
  SKILL_AUDIT_ACTIONS,
  sanitizeSkillAuditEvent,
  type SkillAuditAction,
  type SkillAuditEvent,
  type SkillAuditQuery,
} from "../types/skill-audit-event.js";
import { CreateAuditLogDto } from "../dto/create-audit-log.dto.js";
import { LoggerService } from "../../../common/logging/logger.service.js";

const MAX_SKILL_AUDIT_CANDIDATES = 10_000;

/**
 * 📝 Repository para CRUD de Audit Logs
 * SRP: Responsável APENAS pela persistência de logs de auditoria
 */
@Injectable()
export class AuditLogsRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(data: CreateAuditLogDto): Promise<AuditLogData> {
    try {
      LoggerService.logInfo("Creating audit log entry", {
        data: {
          action: data.action,
          entity: data.entity,
          entity_id: data.entity_id,
        },
      });

      const auditLog = await this.prisma.auditLog.create({
        data: {
          action: data.action,
          entity: data.entity,
          entity_id: data.entity_id,
          resource: data.resource,
          old_values: data.old_values
            ? JSON.stringify(data.old_values)
            : undefined,
          new_values: data.new_values
            ? JSON.stringify(data.new_values)
            : undefined,
          // All audit metadata is encoded through the shared invariant.
          metadata: encodeAuditMetadata(data.metadata),
          user_id: data.user_id,
          user_type: data.user_type as any,
          tenant_id: data.tenant_id,
          tenant_type: data.tenant_type as any,
          ip_address: data.ip_address,
          user_agent: data.user_agent,
        },
      });

      LoggerService.logInfo("Audit log created successfully", {
        data: { auditLogId: auditLog.id },
      });

      return this.formatAuditLog(auditLog);
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`AuditLogsRepository.create failed: ${error.message}`);
      }
      throw new Error("AuditLogsRepository.create failed with unknown error");
    }
  }

  async findMany(filter: AuditLogFilter): Promise<AuditLogData[]> {
    try {
      const where = this.buildWhereClause(filter);

      const logs = await this.prisma.auditLog.findMany({
        where,
        orderBy: { created_at: "desc" },
        take: filter.limit || 50,
        skip: filter.offset || 0,
      });

      return logs.map(this.formatAuditLog);
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(
          `AuditLogsRepository.findMany failed: ${error.message}`,
        );
      }
      throw new Error("AuditLogsRepository.findMany failed with unknown error");
    }
  }

  async findSkillEvents(filter: SkillAuditQuery): Promise<SkillAuditEvent[]> {
    const events = await this.loadSkillAuditEvents(filter);
    return events.slice(filter.offset, filter.offset + filter.limit);
  }

  async countSkillEvents(filter: SkillAuditQuery): Promise<number> {
    // Count the same validated, visibility-filtered candidate set used by the
    // page. This keeps total and page semantics aligned for malformed rows.
    return (await this.loadSkillAuditEvents(filter)).length;
  }

  private async loadSkillAuditEvents(
    filter: SkillAuditQuery,
  ): Promise<SkillAuditEvent[]> {
    const logs = await this.prisma.auditLog.findMany({
      where: this.buildSkillWhereClause(filter),
      orderBy: [{ created_at: "desc" }, { id: "desc" }],
      take: MAX_SKILL_AUDIT_CANDIDATES,
      skip: 0,
    });
    return logs.flatMap((log) => {
      try {
        return [this.formatSkillAuditEvent(log)];
      } catch (error) {
        // A malformed legacy row must not take down a bounded audit page.
        LoggerService.logWarn("Skipping malformed Skill audit row", {
          data: { auditLogId: log.id },
          error: {
            message: "Malformed Skill audit row skipped",
            code: "MALFORMED_SKILL_AUDIT_ROW",
          },
        });
        return [];
      }
    });
  }

  async count(filter: AuditLogFilter): Promise<number> {
    try {
      const where = this.buildWhereClause(filter);
      return await this.prisma.auditLog.count({ where });
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`AuditLogsRepository.count failed: ${error.message}`);
      }
      throw new Error("AuditLogsRepository.count failed with unknown error");
    }
  }

  async deleteOlderThan(tenantId: string, cutoffDate: Date): Promise<number> {
    try {
      LoggerService.logInfo("Deleting old audit logs", {
        data: { tenant_id: tenantId, cutoff_date: cutoffDate },
      });

      const result = await this.prisma.auditLog.deleteMany({
        where: {
          tenant_id: tenantId,
          created_at: {
            lt: cutoffDate,
          },
        },
      });

      LoggerService.logInfo("Old audit logs deleted", {
        data: { tenant_id: tenantId, deleted_count: result.count },
      });

      return result.count;
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(
          `AuditLogsRepository.deleteOlderThan failed: ${error.message}`,
        );
      }
      throw new Error(
        "AuditLogsRepository.deleteOlderThan failed with unknown error",
      );
    }
  }

  /**
   * 🔧 MÉTODOS PRIVADOS
   */

  private buildWhereClause(filter: AuditLogFilter): any {
    const where: any = {};

    if (filter.tenant_id) where.tenant_id = filter.tenant_id;
    if (filter.user_id) where.user_id = filter.user_id;
    if (filter.entity) where.entity = filter.entity;
    if (filter.action) where.action = filter.action;

    // Filtros de data
    if (filter.date_from || filter.date_to) {
      where.created_at = {};
      if (filter.date_from) where.created_at.gte = new Date(filter.date_from);
      if (filter.date_to) where.created_at.lte = new Date(filter.date_to);
    }

    return where;
  }

  private buildSkillWhereClause(filter: SkillAuditQuery): any {
    const where: any = {
      tenant_id: filter.tenantId,
      action: {
        in: SKILL_AUDIT_ACTIONS.map(
          (action) => `SKILL_${action.toUpperCase()}`,
        ),
      },
    };
    if (filter.resourceId) where.entity_id = filter.resourceId;
    if (filter.actorId) where.user_id = filter.actorId;
    if (filter.action) where.action = `SKILL_${filter.action.toUpperCase()}`;
    const metadataClauses: any[] = [];
    if (filter.scope)
      metadataClauses.push({
        metadata: { contains: `\"scope\":\"${filter.scope}\"` },
      });
    if (filter.releaseId)
      metadataClauses.push({
        metadata: { contains: `\"releaseId\":\"${filter.releaseId}\"` },
      });
    if (filter.teamId)
      metadataClauses.push({
        metadata: { contains: `\"teamId\":\"${filter.teamId}\"` },
      });
    if (filter.scope === "personal")
      metadataClauses.push({
        metadata: { contains: `\"ownerId\":\"${filter.personalOwnerId}\"` },
      });
    if (metadataClauses.length) where.AND = metadataClauses;
    if (filter.from || filter.to) {
      where.created_at = {};
      if (filter.from) where.created_at.gte = filter.from;
      if (filter.to) where.created_at.lte = filter.to;
    }
    const needsTeamIsolation =
      !filter.scope || filter.scope === "team" || Boolean(filter.teamId);
    if (needsTeamIsolation && filter.authorizedTeamIds) {
      where.AND = [
        ...(where.AND ?? []),
        {
          OR: [
            ...(filter.scope === undefined
              ? [
                  {
                    AND: [
                      { metadata: { contains: '\"scope\":\"personal\"' } },
                      {
                        metadata: {
                          contains: `\"ownerId\":\"${filter.personalOwnerId}\"`,
                        },
                      },
                    ],
                  },
                  { metadata: { contains: '\"scope\":\"organization\"' } },
                ]
              : []),
            ...filter.authorizedTeamIds.map((teamId) => ({
              metadata: { contains: `\"teamId\":\"${teamId}\"` },
            })),
          ],
        },
      ];
    }
    return where;
  }

  private formatSkillAuditEvent(log: any): SkillAuditEvent {
    const metadata = decodeAuditMetadata(log.metadata);
    const action = String(log.action)
      .replace(/^SKILL_/, "")
      .toLowerCase() as SkillAuditAction;
    return sanitizeSkillAuditEvent({
      actorId: log.user_id ?? "unknown",
      resourceType: log.entity,
      resourceId: log.entity_id ?? log.id,
      action,
      ...(metadata.operation ? { operation: metadata.operation } : {}),
      timestamp: metadata.timestamp ?? new Date(log.created_at).toISOString(),
      scope: metadata.scope,
      result: metadata.result,
      channel: metadata.channel ?? "api",
      correlationId: metadata.correlationId ?? log.id,
      requestId: metadata.requestId ?? metadata.correlationId ?? log.id,
      ...(metadata.reason ? { reason: metadata.reason } : {}),
      ...(metadata.justification
        ? { justification: metadata.justification }
        : {}),
      ...(metadata.releaseId ? { releaseId: metadata.releaseId } : {}),
      ...(metadata.digest ? { digest: metadata.digest } : {}),
      ...(log.tenant_id ? { tenantId: log.tenant_id } : {}),
      ...(metadata.ownerId ? { ownerId: metadata.ownerId } : {}),
      ...(metadata.teamId ? { teamId: metadata.teamId } : {}),
    } as SkillAuditEvent);
  }

  private formatAuditLog(log: any): AuditLogData {
    return {
      id: log.id,
      action: log.action,
      entity: log.entity,
      entity_id: log.entity_id,
      resource: log.resource,
      old_values: log.old_values ? JSON.parse(log.old_values) : undefined,
      new_values: log.new_values ? JSON.parse(log.new_values) : undefined,
      metadata: log.metadata ? JSON.parse(log.metadata) : {},
      user_id: log.user_id,
      user_type: log.user_type,
      tenant_id: log.tenant_id,
      tenant_type: log.tenant_type,
      ip_address: log.ip_address,
      user_agent: log.user_agent,
      created_at: log.created_at,
    };
  }
}
