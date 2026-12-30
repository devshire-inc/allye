import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsOptional, IsObject, IsEnum, IsNotEmpty } from 'class-validator';
import { AuditAction, AuditEntity } from '../types/audit.types.js';

export class CreateAuditLogDto {
  @ApiProperty({ 
    description: 'Ação realizada',
    enum: AuditAction,
    example: AuditAction.LOGIN
  })
  @IsEnum(AuditAction)
  @IsNotEmpty()
  action!: AuditAction;

  @ApiProperty({ 
    description: 'Entidade afetada',
    enum: AuditEntity,
    example: AuditEntity.USER
  })
  @IsEnum(AuditEntity)
  @IsNotEmpty()
  entity!: AuditEntity;

  @ApiPropertyOptional({ 
    description: 'ID da entidade afetada',
    example: 'uuid-123-456'
  })
  @IsOptional()
  @IsString()
  entity_id?: string;

  @ApiProperty({ 
    description: 'Recurso/endpoint acessado',
    example: '/api/users/123'
  })
  @IsString()
  @IsNotEmpty()
  resource!: string;

  @ApiPropertyOptional({ 
    description: 'Valores anteriores (JSON string)',
    example: '{"name":"João","email":"joao@old.com"}'
  })
  @IsOptional()
  @IsString()
  old_values?: string;

  @ApiPropertyOptional({ 
    description: 'Valores novos (JSON string)',
    example: '{"name":"João Silva","email":"joao@new.com"}'
  })
  @IsOptional()
  @IsString()
  new_values?: string;

  @ApiPropertyOptional({ 
    description: 'Metadados adicionais (JSON string)',
    example: '{"correlationId":"abc-123","duration":250}'
  })
  @IsOptional()
  @IsString()
  metadata?: string;

  @ApiPropertyOptional({ 
    description: 'ID do usuário que realizou a ação',
    example: 'user-uuid-123'
  })
  @IsOptional()
  @IsString()
  user_id?: string;

  @ApiPropertyOptional({ 
    description: 'Tipo do usuário',
    example: 'enterprise'
  })
  @IsOptional()
  @IsString()
  user_type?: string;

  @ApiPropertyOptional({ 
    description: 'ID do tenant',
    example: 'tenant-uuid-456'
  })
  @IsOptional()
  @IsString()
  tenant_id?: string;

  @ApiPropertyOptional({ 
    description: 'Tipo do tenant',
    example: 'individual'
  })
  @IsOptional()
  @IsString()
  tenant_type?: string;

  @ApiPropertyOptional({ 
    description: 'Endereço IP do usuário',
    example: '192.168.1.100'
  })
  @IsOptional()
  @IsString()
  ip_address?: string;

  @ApiPropertyOptional({ 
    description: 'User Agent do navegador',
    example: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
  })
  @IsOptional()
  @IsString()
  user_agent?: string;
}
