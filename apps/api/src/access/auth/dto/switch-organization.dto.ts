import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';

export class SwitchOrganizationDto {
  @ApiProperty({ description: 'Id of the organization to open', example: 'uuid-of-the-organization' })
  @IsString({ message: 'Organization id must be a string' })
  @IsNotEmpty({ message: 'Organization id is required' })
  organizationId!: string;

  @ApiProperty({ description: 'Refresh token of the current session', example: 'eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9...' })
  @IsString({ message: 'Refresh token must be a string' })
  @IsNotEmpty({ message: 'Refresh token is required' })
  refreshToken!: string;
}
