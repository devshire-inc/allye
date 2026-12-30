import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsUUID } from 'class-validator';

export class ChangeUserGroupDto {
  @ApiProperty({ 
    description: 'New group of the person',
    example: '00000000-0000-4000-8000-000000000002'
  })
  @IsString()
  @IsUUID()
  newGroupId!: string;
}
