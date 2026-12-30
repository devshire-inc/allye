import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { AuditConfigData } from '../types/audit.types.js';
import { CreateAuditConfigDto, UpdateAuditConfigDto } from '../dto/audit-config.dto.js';
import { LoggerService } from '../../../common/logging/logger.service.js';

/**
 * ⚙️ Repository para CRUD de Audit Config
 * SRP: Responsável APENAS pela persistência de configurações de auditoria
 */
@Injectable()
export class AuditConfigRepository {
  constructor(private readonly prisma: PrismaService) {}

  async create(data: CreateAuditConfigDto): Promise<AuditConfigData> {
    try {
      LoggerService.logInfo('Creating audit config', { 
        data: { tenant_id: data.tenant_id, tenant_type: data.tenant_type } 
      });

      const config = await this.prisma.auditConfig.create({
        data: {
          tenant_id: data.tenant_id,
          tenant_type: data.tenant_type as any,
          is_enabled: data.is_enabled,
          retention_days: data.retention_days,
          log_level: data.log_level as any,
        },
      });

      return this.formatAuditConfig(config);
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`AuditConfigRepository.create failed: ${error.message}`);
      }
      throw new Error('AuditConfigRepository.create failed with unknown error');
    }
  }

  async findByTenant(tenantId: string, tenantType: string): Promise<AuditConfigData | null> {
    try {
      const config = await this.prisma.auditConfig.findUnique({
        where: {
          tenant_id_tenant_type: {
            tenant_id: tenantId,
            tenant_type: tenantType as any,
          },
        },
      });

      return config ? this.formatAuditConfig(config) : null;
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`AuditConfigRepository.findByTenant failed: ${error.message}`);
      }
      throw new Error('AuditConfigRepository.findByTenant failed with unknown error');
    }
  }

  async update(
    tenantId: string, 
    tenantType: string, 
    data: UpdateAuditConfigDto
  ): Promise<AuditConfigData> {
    try {
      LoggerService.logInfo('Updating audit config', { 
        data: { tenant_id: tenantId, tenant_type: tenantType } 
      });

      const config = await this.prisma.auditConfig.update({
        where: {
          tenant_id_tenant_type: {
            tenant_id: tenantId,
            tenant_type: tenantType as any,
          },
        },
        data: {
          is_enabled: data.is_enabled,
          retention_days: data.retention_days,
          log_level: data.log_level as any,
        },
      });

      return this.formatAuditConfig(config);
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`AuditConfigRepository.update failed: ${error.message}`);
      }
      throw new Error('AuditConfigRepository.update failed with unknown error');
    }
  }

  async delete(tenantId: string, tenantType: string): Promise<void> {
    try {
      LoggerService.logInfo('Deleting audit config', { 
        data: { tenant_id: tenantId, tenant_type: tenantType } 
      });

      await this.prisma.auditConfig.delete({
        where: {
          tenant_id_tenant_type: {
            tenant_id: tenantId,
            tenant_type: tenantType as any,
          },
        },
      });
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`AuditConfigRepository.delete failed: ${error.message}`);
      }
      throw new Error('AuditConfigRepository.delete failed with unknown error');
    }
  }

  /**
   * 🔧 MÉTODOS PRIVADOS
   */

  private formatAuditConfig(config: any): AuditConfigData {
    return {
      id: config.id,
      tenant_id: config.tenant_id,
      tenant_type: config.tenant_type,
      is_enabled: config.is_enabled,
      retention_days: config.retention_days,
      log_level: config.log_level,
      created_at: config.created_at,
    };
  }
}
