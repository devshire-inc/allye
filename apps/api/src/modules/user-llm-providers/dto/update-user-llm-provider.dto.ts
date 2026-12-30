import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString, MinLength } from 'class-validator';

export class UpdateUserLlmProviderDto {
  @ApiPropertyOptional({
    description: 'New API key for the provider',
    example: 'sk-...',
    minLength: 10,
  })
  @IsOptional()
  @IsString()
  @MinLength(10, { message: 'API key is too short' })
  apiKey?: string;

  @ApiPropertyOptional({
    description: 'Whether the provider is active',
    example: true,
  })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
