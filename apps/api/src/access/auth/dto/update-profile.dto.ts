import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class UpdateProfileDto {
  @ApiPropertyOptional({ 
    description: 'User full name', 
    example: 'Bento Ferreira',
    maxLength: 100
  })
  @IsOptional()
  @IsString({ message: 'Name must be a string' })
  @MaxLength(100, { message: 'Name must be at most 100 characters long' })
  name?: string;

  @ApiPropertyOptional({ 
    description: 'User metadata in JSON string format', 
    example: '{"bio": "Full Stack Developer", "location": "São Paulo"}'
  })
  @IsOptional()
  @IsString({ message: 'Metadata must be a string' })
  metadata?: string;
}
