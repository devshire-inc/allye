import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsEnum, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { SupportedLanguage } from '../../../common/enums/supported-language.enum.js';
import { IsNewPassword } from '../../../common/validation/new-password.decorator.js';

export class SignupDto {
  @ApiProperty({ description: 'User full name', example: 'Bento Ferreira' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;

  @ApiProperty({ description: 'User email address', example: 'bento@empresa.com' })
  @IsEmail()
  @IsNotEmpty()
  @MaxLength(100)
  email!: string;

  @ApiProperty({ description: 'User password (at most 72 bytes in UTF-8)', example: 'senha123', minLength: 8, maxLength: 72 })
  @IsString()
  @IsNotEmpty()
  @IsNewPassword()
  password!: string;

  @ApiProperty({ description: 'Company/organization name', example: 'Minha Empresa' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  tenantName!: string;

  @ApiPropertyOptional({ description: 'Company description', example: 'Software development company' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  tenantDescription?: string;

  @ApiProperty({ description: 'Default team name', example: 'Development Team' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  teamName!: string;

  @ApiPropertyOptional({ description: 'User preferred language', enum: SupportedLanguage, default: SupportedLanguage.EN_US })
  @IsOptional()
  @IsEnum(SupportedLanguage)
  language?: SupportedLanguage = SupportedLanguage.EN_US;
}
