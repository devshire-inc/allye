import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsNotEmpty, IsOptional, IsEnum } from 'class-validator';

export enum TenantUserStatus {
  ACTIVE = 'active',
  INACTIVE = 'inactive',
  SUSPENDED = 'suspended',
  INVITED = 'invited',
}

export class CreateTenantUserDto {
  @ApiProperty({ description: 'User ID', example: 'uuid-do-usuario' })
  @IsString()
  @IsNotEmpty()
  userId!: string;

  @ApiProperty({ description: 'User email address', example: 'usuario@empresa.com' })
  @IsString()
  @IsNotEmpty()
  email!: string;

  @ApiProperty({ description: 'User full name', example: 'Nome do Usuário' })
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiPropertyOptional({ 
    description: 'User status in tenant',
    enum: TenantUserStatus,
    example: TenantUserStatus.ACTIVE
  })
  @IsOptional()
  @IsEnum(TenantUserStatus)
  status?: TenantUserStatus;
}
