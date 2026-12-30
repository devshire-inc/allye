import { IsString, IsInt, IsOptional, Max, IsIn, IsUUID, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateAttachmentDto {
  @ApiProperty({ maxLength: 1024 })
  @IsString()
  @MaxLength(1024)
  storagePath!: string;

  @ApiProperty()
  @IsString()
  @IsIn(['comment', 'epic', 'spec', 'task'])
  @MaxLength(50)
  entityType!: string;

  @ApiProperty()
  @IsString()
  @IsUUID()
  entityId!: string;

  @ApiProperty()
  @IsString()
  @MaxLength(255)
  filename!: string;

  @ApiProperty()
  @IsString()
  @MaxLength(100)
  mimeType!: string;

  @ApiProperty()
  @IsInt()
  @Max(10485760)
  sizeBytes!: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  width?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  height?: number;
}
