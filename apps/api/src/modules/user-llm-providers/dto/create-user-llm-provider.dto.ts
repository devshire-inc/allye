import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsNotEmpty, IsString, MinLength } from 'class-validator';
import { LlmProvider } from '@prisma/client';

export class CreateUserLlmProviderDto {
  @ApiProperty({
    description: 'LLM provider',
    enum: LlmProvider,
    example: 'openai',
  })
  @IsEnum(LlmProvider)
  @IsNotEmpty()
  provider!: LlmProvider;

  @ApiProperty({
    description: 'API key for the provider',
    example: 'sk-...',
    minLength: 10,
  })
  @IsString()
  @IsNotEmpty()
  @MinLength(10, { message: 'API key is too short' })
  apiKey!: string;
}
