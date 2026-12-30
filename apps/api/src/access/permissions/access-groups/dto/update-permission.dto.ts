import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';

export class UpdatePermissionDto {
  @ApiProperty({ 
    description: 'Se a permissão está habilitada',
    example: false
  })
  @IsBoolean()
  isGranted!: boolean;
}
