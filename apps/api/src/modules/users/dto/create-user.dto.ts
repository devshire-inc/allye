import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsEnum, IsNotEmpty, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { SupportedLanguage } from '../../../common/enums/supported-language.enum.js';

export enum UserType {
  INDIVIDUAL = 'individual',
  ENTERPRISE = 'enterprise',
}

export enum UserStatus {
  ACTIVE = 'active',
  INACTIVE = 'inactive',
  SUSPENDED = 'suspended',
  INVITED = 'invited',
}

export class CreateUserDto {
  @ApiProperty({ description: 'User full name', maxLength: 100 })
  @IsString()
  @MaxLength(100)
  name!: string;

  @ApiProperty({ description: 'User email address', maxLength: 100 })
  @IsEmail()
  @MaxLength(100)
  email!: string;

  @ApiPropertyOptional({ description: 'User type', enum: UserType, default: UserType.INDIVIDUAL })
  @IsOptional()
  @IsEnum(UserType)
  type?: UserType = UserType.INDIVIDUAL;

  @ApiProperty({ description: 'Team ID to associate user with', example: 'c2d3e4f5-a6b7-8901-cccc-ddddeeeeffff' })
  @IsNotEmpty()
  @IsUUID()
  teamId!: string;

  @ApiPropertyOptional({ description: 'User preferred language', enum: SupportedLanguage, default: SupportedLanguage.EN_US })
  @IsOptional()
  @IsEnum(SupportedLanguage)
  language?: SupportedLanguage = SupportedLanguage.EN_US;

  @ApiPropertyOptional({ description: 'User metadata in JSON string format', maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  metadata?: string = '';

  @ApiPropertyOptional({
    description: 'ID do grupo de acesso para associar o usuário',
    example: 'ea51bb5a-a742-46a9-ac3b-b196ea0e7977'
  })
  @IsOptional()
  @IsUUID()
  accessGroupId?: string;
}
