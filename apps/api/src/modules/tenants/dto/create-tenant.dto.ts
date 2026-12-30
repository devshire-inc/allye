import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';

export enum TenantType {
  INDIVIDUAL = 'individual',
  ENTERPRISE = 'enterprise',
}

export enum TenantStatus {
  ACTIVE = 'active',
  INACTIVE = 'inactive',
  SUSPENDED = 'suspended',
}

export class CreateTenantDto {
  @ApiProperty({ description: 'Tenant organization name', maxLength: 100 })
  @IsString()
  @MaxLength(100)
  name!: string;

  @ApiPropertyOptional({ description: 'Tenant description', maxLength: 200 })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  description?: string;

  @ApiProperty({ description: 'Tenant type', enum: TenantType })
  @IsEnum(TenantType)
  type!: TenantType;

  @ApiProperty({ description: 'Plan ID associated with tenant' })
  @IsString()
  planId!: string;

  @ApiPropertyOptional({ description: 'Tenant status', enum: TenantStatus, default: TenantStatus.ACTIVE })
  @IsOptional()
  @IsEnum(TenantStatus)
  status?: TenantStatus = TenantStatus.ACTIVE;


}
