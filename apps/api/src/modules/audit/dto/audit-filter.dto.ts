import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsOptional, IsDateString, IsInt, Min, Max, IsEnum } from 'class-validator';
import { Transform } from 'class-transformer';
import { AuditAction, AuditEntity } from '../types/audit.types.js';

export class AuditLogFilterDto {
  @ApiPropertyOptional({ 
    description: 'Filtrar por tenant ID',
    example: 'tenant-uuid-123'
  })
  @IsOptional()
  @IsString()
  tenant_id?: string;

  @ApiPropertyOptional({ 
    description: 'Filtrar por usuário ID',
    example: 'user-uuid-456'
  })
  @IsOptional()
  @IsString()
  user_id?: string;

  @ApiPropertyOptional({ 
    description: 'Filtrar por entidade',
    enum: AuditEntity,
    example: AuditEntity.USER
  })
  @IsOptional()
  @IsEnum(AuditEntity)
  entity?: AuditEntity;

  @ApiPropertyOptional({ 
    description: 'Filtrar por ação',
    enum: AuditAction,
    example: AuditAction.LOGIN
  })
  @IsOptional()
  @IsEnum(AuditAction)
  action?: AuditAction;

  @ApiPropertyOptional({ 
    description: 'Data de início (ISO 8601)',
    example: '2025-01-01T00:00:00.000Z'
  })
  @IsOptional()
  @IsDateString()
  date_from?: string;

  @ApiPropertyOptional({ 
    description: 'Data de fim (ISO 8601)',
    example: '2025-12-31T23:59:59.999Z'
  })
  @IsOptional()
  @IsDateString()
  date_to?: string;

  @ApiPropertyOptional({ 
    description: 'Número de registros por página',
    example: 50,
    minimum: 1,
    maximum: 100
  })
  @IsOptional()
  @Transform(({ value }) => parseInt(value))
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 50;

  @ApiPropertyOptional({ 
    description: 'Offset para paginação',
    example: 0,
    minimum: 0
  })
  @IsOptional()
  @Transform(({ value }) => parseInt(value))
  @IsInt()
  @Min(0)
  offset?: number = 0;
}
