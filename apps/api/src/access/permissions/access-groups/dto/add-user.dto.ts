import { ApiProperty } from '@nestjs/swagger';
import { IsString, IsUUID } from 'class-validator';

export class AddUserDto {
  @ApiProperty({ 
    description: 'Person to add to the group',
    example: '00000000-0000-4000-8000-000000000001'
  })
  @IsString()
  @IsUUID()
  userId!: string;
}
