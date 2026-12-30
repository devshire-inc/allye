import { IsString, IsInt, Max, Min, IsIn, IsUUID, MaxLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class CreateSignedUrlDto {
  @ApiProperty({ description: 'Entity type', example: 'task' })
  @IsString()
  @IsIn(['comment', 'epic', 'spec', 'task'])
  @MaxLength(50)
  entityType!: string;

  @ApiProperty({ description: 'Entity ID (UUID)', format: 'uuid' })
  @IsString()
  @IsUUID()
  entityId!: string;

  @ApiProperty({ description: 'Original filename' })
  @IsString()
  @MaxLength(255)
  filename!: string;

  @ApiProperty({ description: 'MIME type', example: 'image/png' })
  @IsString()
  @IsIn(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
  @MaxLength(100)
  mimeType!: string;

  @ApiProperty({ description: 'File size in bytes (max 10MB)' })
  @IsInt()
  @Min(1)
  @Max(10485760)
  sizeBytes!: number;
}
