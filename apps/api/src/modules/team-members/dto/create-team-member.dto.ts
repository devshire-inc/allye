import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsNotEmpty, IsOptional, IsUUID } from 'class-validator';

export class CreateTeamMemberDto {
  @ApiProperty({ description: 'User ID to add to the team' })
  @IsUUID()
  @IsNotEmpty()
  user_id!: string;

  @ApiPropertyOptional({ description: 'Role in the team', enum: ['owner', 'admin', 'member', 'viewer'], default: 'member' })
  @IsOptional()
  @IsEnum(['owner', 'admin', 'member', 'viewer'])
  role?: string = 'member';
}
