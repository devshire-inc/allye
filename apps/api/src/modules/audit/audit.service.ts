import { Injectable, NotFoundException } from "@nestjs/common";
import { AuditLogsRepository } from "./infrastructure/audit-logs.repository.js";
import { AuditConfigRepository } from "./infrastructure/audit-config.repository.js";
import { AuditCleanupService } from "./services/audit-cleanup.service.js";
import { CreateAuditLogDto } from "./dto/create-audit-log.dto.js";
import {
  CreateAuditConfigDto,
  UpdateAuditConfigDto,
} from "./dto/audit-config.dto.js";
import { AuditLogFilterDto } from "./dto/audit-filter.dto.js";
import { SkillAuditFilterDto } from "./dto/skill-audit-filter.dto.js";
import { type SkillAuditQuery } from "./types/skill-audit-event.js";
import {
  AuditAction,
  AuditEntity,
  AuditLogData,
  AuditConfigData,
  AuditContext,
  AuditLogLevel,
  AuditLogFilter,
  decodeAuditMetadata,
  encodeAuditMetadata,
} from "./types/audit.types.js";
import {
  safeAuditDiagnostic,
  sanitizeSkillAuditEvent,
  toCreateAuditLogDto,
  type SkillAuditEvent,
} from "./types/skill-audit-event.js";
import { LoggerService } from "../../common/logging/logger.service.js";

/**
 * 📋 Service principal de auditoria
 * SRP: Orquestra operações de auditoria e aplica regras de negócio
 * DIP: Depende de abstrações (repositories), não de implementações
 * OCP: Extensível para novos tipos de auditoria sem modificar código existente
 */
@Injectable()
export class AuditService {
  constructor(
    private readonly auditLogsRepository: AuditLogsRepository,
    private readonly auditConfigRepository: AuditConfigRepository,
    private readonly auditCleanupService: AuditCleanupService,
  ) {}

  /**
   * 📝 OPERAÇÕES DE LOGS
   */

  async createAuditLog(
    dto: CreateAuditLogDto,
    context?: AuditContext,
  ): Promise<AuditLogData> {
    try {
      // Aplicar contexto se fornecido; Skill writes are normalized from it.
      const enrichedDto = this.enrichLogWithContext(dto, context);
      const safeDto = this.normalizeManualSkillAudit(enrichedDto, context);

      // Verificar se auditoria está habilitada para o tenant
      if (safeDto.tenant_id) {
        const isEnabled = await this.isAuditEnabled(
          safeDto.tenant_id,
          enrichedDto.tenant_type || "individual",
        );
        if (!isEnabled) {
          LoggerService.logInfo(
            "Audit disabled for tenant, skipping log creation",
            {
              tenant: { id: safeDto.tenant_id },
            },
          );
          // Retorna log mock para não quebrar o fluxo
          return this.createMockAuditLog(safeDto);
        }
      }

      return await this.auditLogsRepository.create(safeDto);
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`AuditService.createAuditLog failed: ${error.message}`);
      }
      throw new Error("AuditService.createAuditLog failed with unknown error");
    }
  }

  /**
   * Records a canonical internal Skill event without allowing audit failures to
   * alter the operation that produced it. The caller retains the API result or
   * error; this method is deliberately best-effort.
   */
  async recordSkillAuditEvent(
    event: SkillAuditEvent,
  ): Promise<AuditLogData | undefined> {
    try {
      return await this.createAuditLog(toCreateAuditLogDto(event), {
        userId: event.actorId,
        tenantId: event.tenantId,
        correlationId: event.correlationId,
        requestId: event.requestId,
        teamId: event.teamId,
        ownerId: event.ownerId,
        scope: event.scope,
        forceIdentity: false,
      });
    } catch (error) {
      LoggerService.logError("Failed to record Skill audit event", {
        error: {
          message: "Skill audit persistence failed",
          code: safeAuditDiagnostic(error, "SKILL_AUDIT_PERSISTENCE_FAILED"),
        },
        data: {
          action: event.action,
          resourceId: event.resourceId,
          channel: event.channel,
        },
      });
      return undefined;
    }
  }

  async getSkillAuditEvents(
    filter: SkillAuditFilterDto,
    authorization: {
      tenantId: string;
      userId: string;
      authorizedTeamIds?: readonly string[];
    },
  ) {
    if (!authorization.tenantId)
      throw new NotFoundException("Audit scope not found");
    const authorizedTeamIds = authorization.authorizedTeamIds ?? [];
    if (filter.teamId && !authorizedTeamIds.includes(filter.teamId)) {
      return { data: [], total: 0, limit: filter.limit, offset: filter.offset };
    }
    const query: SkillAuditQuery = {
      tenantId: authorization.tenantId,
      personalOwnerId: authorization.userId,
      authorizedTeamIds,
      resourceId: filter.resourceId,
      action: filter.action,
      actorId: filter.actorId,
      scope: filter.scope,
      teamId: filter.teamId,
      releaseId: filter.releaseId,
      from: filter.from ? new Date(filter.from) : undefined,
      to: filter.to ? new Date(filter.to) : undefined,
      limit: Math.min(100, Math.max(1, filter.limit ?? 50)),
      offset: Math.min(10_000, Math.max(0, filter.offset ?? 0)),
    };
    const [data, total] = await Promise.all([
      this.auditLogsRepository.findSkillEvents(query),
      this.auditLogsRepository.countSkillEvents(query),
    ]);
    return { data, total, limit: query.limit, offset: query.offset };
  }

  async getAuditLogs(
    filter: AuditLogFilterDto,
  ): Promise<{ logs: AuditLogData[]; total: number }> {
    try {
      // Converter strings de data para Date objects
      const auditFilter: AuditLogFilter = {
        ...filter,
        date_from: filter.date_from ? new Date(filter.date_from) : undefined,
        date_to: filter.date_to ? new Date(filter.date_to) : undefined,
      };

      const [logs, total] = await Promise.all([
        this.auditLogsRepository.findMany(auditFilter),
        this.auditLogsRepository.count(auditFilter),
      ]);

      return { logs, total };
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`AuditService.getAuditLogs failed: ${error.message}`);
      }
      throw new Error("AuditService.getAuditLogs failed with unknown error");
    }
  }

  /**
   * ⚙️ OPERAÇÕES DE CONFIG
   */

  async getAuditConfig(
    tenantId: string,
    tenantType: string = "individual",
  ): Promise<AuditConfigData> {
    try {
      let config = await this.auditConfigRepository.findByTenant(
        tenantId,
        tenantType,
      );

      // Criar config padrão se não existir
      if (!config) {
        config = await this.createDefaultAuditConfig(tenantId, tenantType);
      }

      return config;
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`AuditService.getAuditConfig failed: ${error.message}`);
      }
      throw new Error("AuditService.getAuditConfig failed with unknown error");
    }
  }

  async updateAuditConfig(
    tenantId: string,
    tenantType: string = "individual",
    data: UpdateAuditConfigDto,
    actorUserId?: string,
  ): Promise<AuditConfigData> {
    try {
      // Verificar se config existe
      const existingConfig = await this.auditConfigRepository.findByTenant(
        tenantId,
        tenantType,
      );
      if (!existingConfig) {
        throw new NotFoundException("Audit configuration not found for tenant");
      }

      // Written before the change and straight to the table, so switching auditing off (or
      // having it off) cannot skip it. A change that cannot be recorded is not made.
      await this.auditLogsRepository.create({
        action: AuditAction.UPDATE_AUDIT_CONFIG,
        entity: AuditEntity.TENANT,
        entity_id: tenantId,
        resource: "audit_config",
        user_id: actorUserId,
        tenant_id: tenantId,
        tenant_type: "individual",
        old_values: {
          is_enabled: existingConfig.is_enabled,
          retention_days: existingConfig.retention_days,
          log_level: existingConfig.log_level,
        },
        new_values: { ...data },
      } as unknown as CreateAuditLogDto);

      return await this.auditConfigRepository.update(
        tenantId,
        tenantType,
        data,
      );
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(
          `AuditService.updateAuditConfig failed: ${error.message}`,
        );
      }
      throw new Error(
        "AuditService.updateAuditConfig failed with unknown error",
      );
    }
  }

  /**
   * 🧹 OPERAÇÕES DE LIMPEZA
   */

  async cleanupOldLogs(
    tenantId: string,
    tenantType: string = "individual",
    actorUserId?: string,
  ): Promise<number> {
    try {
      return await this.auditCleanupService.cleanupLogsForTenant(
        tenantId,
        tenantType,
        actorUserId,
      );
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`AuditService.cleanupOldLogs failed: ${error.message}`);
      }
      throw new Error("AuditService.cleanupOldLogs failed with unknown error");
    }
  }

  /**
   * 🔧 MÉTODOS AUXILIARES PRIVADOS
   */

  private enrichLogWithContext(
    dto: CreateAuditLogDto,
    context?: AuditContext,
  ): CreateAuditLogDto {
    if (!context) return dto;

    const metadata = decodeAuditMetadata(dto.metadata);
    if (context.correlationId) metadata.correlationId = context.correlationId;
    if (context.requestId) metadata.requestId = context.requestId;
    return {
      ...dto,
      user_id: context.forceIdentity
        ? context.userId
        : dto.user_id || context.userId,
      tenant_id: context.forceIdentity
        ? context.tenantId
        : dto.tenant_id || context.tenantId,
      tenant_type: context.forceIdentity
        ? context.tenantType
        : dto.tenant_type || context.tenantType,
      user_type: context.forceIdentity
        ? context.userType
        : dto.user_type || context.userType,
      ip_address: dto.ip_address || context.ipAddress,
      user_agent: dto.user_agent || context.userAgent,
      metadata: encodeAuditMetadata(metadata),
    };
  }

  private normalizeManualSkillAudit(
    dto: CreateAuditLogDto,
    context?: AuditContext,
  ): CreateAuditLogDto {
    if (!String(dto.action).startsWith("SKILL_")) return dto;
    if (!context?.forceIdentity) return dto;
    if (!context.userId || !context.scope || !context.ownerId) {
      throw new Error(
        "Manual Skill audit events require authenticated server context",
      );
    }
    const metadata = decodeAuditMetadata(dto.metadata);
    const action = String(dto.action)
      .replace(/^SKILL_/, "")
      .toLowerCase() as SkillAuditEvent["action"];
    const event = sanitizeSkillAuditEvent({
      actorId: context.userId,
      resourceType: dto.entity as SkillAuditEvent["resourceType"],
      resourceId: dto.entity_id ?? "",
      action,
      timestamp: metadata.timestamp as string,
      scope: context.scope,
      result: metadata.result as SkillAuditEvent["result"],
      channel: "api",
      correlationId: (context.correlationId ??
        metadata.correlationId) as string,
      requestId: (context.requestId ?? metadata.requestId) as string,
      ...(metadata.reason ? { reason: metadata.reason as string } : {}),
      ...(metadata.justification
        ? { justification: metadata.justification as string }
        : {}),
      ...(metadata.releaseId
        ? { releaseId: metadata.releaseId as string }
        : {}),
      ...(metadata.digest ? { digest: metadata.digest as string } : {}),
      tenantId: context.tenantId,
      ownerId: context.ownerId,
      ...(context.scope === "team" && context.teamId
        ? { teamId: context.teamId }
        : {}),
    });
    return {
      ...toCreateAuditLogDto(event),
      // Manual Skill input cannot forge the persistence resource or snapshots.
      resource: `${event.resourceType}/${event.resourceId}`,
      old_values: undefined,
      new_values: undefined,
      user_id: context.userId,
      tenant_id: context.tenantId,
    };
  }

  private async isAuditEnabled(
    tenantId: string,
    tenantType: string,
  ): Promise<boolean> {
    try {
      const config = await this.auditConfigRepository.findByTenant(
        tenantId,
        tenantType,
      );
      return config?.is_enabled ?? true; // Default habilitado
    } catch (error) {
      // Em caso de erro, assume habilitado por segurança
      return true;
    }
  }

  private async createDefaultAuditConfig(
    tenantId: string,
    tenantType: string,
  ): Promise<AuditConfigData> {
    const defaultConfig: CreateAuditConfigDto = {
      tenant_id: tenantId,
      tenant_type: tenantType,
      is_enabled: true,
      retention_days: 365,
      log_level: AuditLogLevel.INFO,
    };

    return await this.auditConfigRepository.create(defaultConfig);
  }

  private createMockAuditLog(dto: CreateAuditLogDto): AuditLogData {
    return {
      id: "mock-" + Date.now(),
      action: dto.action,
      entity: dto.entity,
      entity_id: dto.entity_id,
      resource: dto.resource,
      old_values: dto.old_values,
      new_values: dto.new_values,
      metadata: dto.metadata,
      user_id: dto.user_id,
      user_type: dto.user_type,
      tenant_id: dto.tenant_id,
      tenant_type: dto.tenant_type,
      ip_address: dto.ip_address,
      user_agent: dto.user_agent,
      created_at: new Date(),
    };
  }
}
