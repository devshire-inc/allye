import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsOptional, IsNotEmpty, IsBoolean } from 'class-validator';

export class CreateAccessGroupDto {
  @ApiProperty({ description: 'Access group name', example: 'Admin Group' })
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiPropertyOptional({ description: 'Group description', example: 'Group with all administrative permissions' })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional({ 
    description: 'Whether this is a default group',
    example: false
  })
  @IsOptional()
  @IsBoolean()
  is_default?: boolean;
}
