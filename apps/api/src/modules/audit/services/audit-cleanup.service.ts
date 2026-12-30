import { Injectable } from '@nestjs/common';
import { AuditLogsRepository } from '../infrastructure/audit-logs.repository.js';
import { AuditConfigRepository } from '../infrastructure/audit-config.repository.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { CreateAuditLogDto } from '../dto/create-audit-log.dto.js';
import { AuditAction, AuditEntity } from '../types/audit.types.js';

/**
 * Deletes audit entries older than the retention of the organization, when a person starts the cleanup
 */
@Injectable()
export class AuditCleanupService {
  constructor(
    private readonly auditLogsRepository: AuditLogsRepository,
    private readonly auditConfigRepository: AuditConfigRepository,
  ) {}

  /**
   * Deletes the old entries of one tenant
   * `actorUserId`: the person who started a manual cleanup
   */
  async cleanupLogsForTenant(tenantId: string, tenantType: string, actorUserId?: string): Promise<number> {
    try {
      LoggerService.logInfo('Starting audit logs cleanup for tenant', { 
        tenant: { id: tenantId, type: tenantType } 
      });

      // 1. Settings of the tenant
      const config = await this.auditConfigRepository.findByTenant(tenantId, tenantType);
      
      if (!config) {
        LoggerService.logWarn('No audit config found for tenant, skipping cleanup', { 
          tenant: { id: tenantId } 
        });
        return 0;
      }

      // 2. Cutoff date
      const cutoffDate = this.calculateCutoffDate(config.retention_days);

      // 3. recorded first and straight to the table, so auditing switched off cannot skip it.
      // A cleanup that cannot be recorded deletes nothing.
      await this.auditLogsRepository.create({
        action: AuditAction.CLEANUP_AUDIT_LOGS,
        entity: AuditEntity.TENANT,
        entity_id: tenantId,
        resource: 'audit_logs',
        user_id: actorUserId,
        tenant_id: tenantId,
        tenant_type: 'individual',
        new_values: { retention_days: config.retention_days, older_than: cutoffDate.toISOString() },
      } as unknown as CreateAuditLogDto);

      // 4. Executar limpeza
      const deletedCount = await this.auditLogsRepository.deleteOlderThan(tenantId, cutoffDate);

      LoggerService.logInfo('Audit logs cleanup completed', { 
        data: { 
          tenant_id: tenantId, 
          retention_days: config.retention_days,
          deleted_count: deletedCount 
        } 
      });

      return deletedCount;
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`AuditCleanupService.cleanupLogsForTenant failed: ${error.message}`);
      }
      throw new Error('AuditCleanupService.cleanupLogsForTenant failed with unknown error');
    }
  }

  private calculateCutoffDate(retentionDays: number): Date {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - retentionDays);
    return cutoffDate;
  }
}
