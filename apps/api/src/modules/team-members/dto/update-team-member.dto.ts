import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsNotEmpty } from 'class-validator';

export class UpdateTeamMemberDto {
  @ApiProperty({ description: 'Role in the team', enum: ['owner', 'admin', 'member', 'viewer'] })
  @IsEnum(['owner', 'admin', 'member', 'viewer'])
  @IsNotEmpty()
  role!: string;
}
