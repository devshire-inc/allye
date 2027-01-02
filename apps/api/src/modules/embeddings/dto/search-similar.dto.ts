import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsNumber,
  IsEnum,
  IsArray,
  Min,
  Max,
  MaxLength,
} from 'class-validator'

export enum SearchableTable {
  MEMORIES = 'memories',
}

export class SearchSimilarDto {
  @ApiProperty({
    description: 'Query text to find similar content',
    example: 'How to configure authentication?',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(10000)
  query!: string

  @ApiPropertyOptional({
    description: 'Tables to search in',
    enum: SearchableTable,
    isArray: true,
    default: [SearchableTable.MEMORIES],
  })
  @IsOptional()
  @IsArray()
  @IsEnum(SearchableTable, { each: true })
  tables?: SearchableTable[] = [SearchableTable.MEMORIES]

  @ApiPropertyOptional({
    description: 'Maximum number of results per table',
    default: 10,
    minimum: 1,
    maximum: 100,
  })
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(100)
  limit?: number = 10

  @ApiPropertyOptional({
    description: 'Minimum similarity threshold (0.0 to 1.0)',
    default: 0.7,
    minimum: 0,
    maximum: 1,
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  // No property initializer: an omitted threshold resolves to the ACTIVE
  // version's default (documented 0.7 for v1, AC-07); a supplied one wins.
  threshold?: number
}

export class SearchSimilarResponseDto {
  @ApiProperty({ description: 'Entity ID' })
  id!: string

  @ApiProperty({ description: 'Source table' })
  table!: string

  @ApiProperty({ description: 'Title or key of the entity' })
  title!: string

  @ApiProperty({ description: 'Content preview' })
  content!: string

  @ApiProperty({ description: 'Similarity score (0.0 to 1.0); 0 for a text search result' })
  similarity!: number
}
