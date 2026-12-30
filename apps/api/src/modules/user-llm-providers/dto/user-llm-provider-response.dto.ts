import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { LlmProvider } from '@prisma/client';

export class UserLlmProviderResponseDto {
  @ApiProperty({
    description: 'Provider ID',
    example: '550e8400-e29b-41d4-a716-446655440000',
  })
  id!: string;

  @ApiProperty({
    description: 'LLM provider',
    enum: LlmProvider,
    example: 'openai',
  })
  provider!: LlmProvider;

  @ApiProperty({
    description: 'Masked API key (last 4 characters)',
    example: '****...abcd',
  })
  apiKeyMasked!: string;

  @ApiProperty({
    description: 'Whether the provider is active',
    example: true,
  })
  isActive!: boolean;

  @ApiPropertyOptional({
    description: 'Last time the provider was used',
    example: '2024-01-15T10:30:00Z',
  })
  lastUsedAt!: Date | null;

  @ApiProperty({
    description: 'Creation date',
    example: '2024-01-15T10:30:00Z',
  })
  createdAt!: Date;

  @ApiProperty({
    description: 'Last update date',
    example: '2024-01-15T10:30:00Z',
  })
  updatedAt!: Date;
}
