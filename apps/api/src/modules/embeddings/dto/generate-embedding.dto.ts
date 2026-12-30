import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsString,
  IsNotEmpty,
  IsOptional,
  IsEnum,
  MaxLength,
} from 'class-validator'

export enum EmbeddingTaskType {
  RETRIEVAL_QUERY = 'RETRIEVAL_QUERY',
  RETRIEVAL_DOCUMENT = 'RETRIEVAL_DOCUMENT',
  SEMANTIC_SIMILARITY = 'SEMANTIC_SIMILARITY',
  CLASSIFICATION = 'CLASSIFICATION',
  CLUSTERING = 'CLUSTERING',
}

/** Longest text of one embedding. */
export const EMBEDDING_TEXT_MAX_LENGTH = 10000
/** Most texts of one batch request: exactly one call to the provider. */
export const EMBEDDING_BATCH_MAX_TEXTS = 50

export class GenerateEmbeddingDto {
  @ApiProperty({
    description: 'Text to generate embedding for',
    example: 'How to implement authentication in NestJS?',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(EMBEDDING_TEXT_MAX_LENGTH)
  text!: string

  @ApiPropertyOptional({
    description: 'Task type for embedding optimization',
    enum: EmbeddingTaskType,
    default: EmbeddingTaskType.RETRIEVAL_DOCUMENT,
  })
  @IsOptional()
  @IsEnum(EmbeddingTaskType)
  taskType?: EmbeddingTaskType = EmbeddingTaskType.RETRIEVAL_DOCUMENT
}

export class BatchGenerateEmbeddingDto {
  @ApiProperty({
    description: 'Array of texts to generate embeddings for',
    example: ['Text 1', 'Text 2', 'Text 3'],
    maxItems: EMBEDDING_BATCH_MAX_TEXTS,
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(EMBEDDING_BATCH_MAX_TEXTS)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(EMBEDDING_TEXT_MAX_LENGTH, { each: true })
  texts!: string[]

  @ApiPropertyOptional({
    description: 'Task type for embedding optimization',
    enum: EmbeddingTaskType,
    default: EmbeddingTaskType.RETRIEVAL_DOCUMENT,
  })
  @IsOptional()
  @IsEnum(EmbeddingTaskType)
  taskType?: EmbeddingTaskType = EmbeddingTaskType.RETRIEVAL_DOCUMENT
}
