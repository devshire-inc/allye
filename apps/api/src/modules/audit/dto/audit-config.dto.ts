import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsBoolean, IsInt, IsEnum, IsNotEmpty, Min, Max } from 'class-validator';
import { AuditLogLevel } from '../types/audit.types.js';

export class CreateAuditConfigDto {
  @ApiProperty({ 
    description: 'ID do tenant',
    example: 'tenant-uuid-123'
  })
  @IsString()
  @IsNotEmpty()
  tenant_id!: string;

  @ApiProperty({ 
    description: 'Tipo do tenant',
    example: 'individual'
  })
  @IsString()
  @IsNotEmpty()
  tenant_type!: string;

  @ApiProperty({ 
    description: 'Se a auditoria está habilitada',
    example: true
  })
  @IsBoolean()
  is_enabled!: boolean;

  @ApiProperty({ 
    description: 'Dias de retenção dos logs',
    example: 365,
    minimum: 1,
    maximum: 2555 // ~7 anos
  })
  @IsInt()
  @Min(1)
  @Max(2555)
  retention_days!: number;

  @ApiProperty({ 
    description: 'Nível de log de auditoria',
    enum: AuditLogLevel,
    example: AuditLogLevel.INFO
  })
  @IsEnum(AuditLogLevel)
  log_level!: AuditLogLevel;
}

export class UpdateAuditConfigDto {
  @ApiPropertyOptional({ 
    description: 'Se a auditoria está habilitada',
    example: true
  })
  @IsBoolean()
  is_enabled?: boolean;

  @ApiPropertyOptional({ 
    description: 'Dias de retenção dos logs',
    example: 365,
    minimum: 1,
    maximum: 2555
  })
  @IsInt()
  @Min(1)
  @Max(2555)
  retention_days?: number;

  @ApiPropertyOptional({ 
    description: 'Nível de log de auditoria',
    enum: AuditLogLevel,
    example: AuditLogLevel.INFO
  })
  @IsEnum(AuditLogLevel)
  log_level?: AuditLogLevel;
}
