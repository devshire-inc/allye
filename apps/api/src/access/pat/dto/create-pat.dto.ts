import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsDateString, IsOptional, IsString, MaxLength } from 'class-validator';

export class CreatePatDto {
  @ApiProperty({ example: 'cursor-macbook' })
  @IsString()
  @MaxLength(100)
  name!: string;

  @ApiPropertyOptional({ type: [String], example: ['read:memories', 'write:memories'] })
  @IsOptional()
  @IsArray()
  scopes?: string[];

  @ApiPropertyOptional({ example: '2026-01-01T00:00:00.000Z' })
  @IsOptional()
  @IsDateString()
  expiresAt?: string;

  @ApiPropertyOptional({ example: 'cursor' })
  @IsOptional()
  @IsString()
  source?: string;
}
