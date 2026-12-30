import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';

/** The body of the preview and of joining signed in (ALY-332 D-04): only the link of the mail. */
export class InviteLinkDto {
  @ApiProperty({ description: 'Link token from the invite email', example: 'abc123def456...' })
  @IsString({ message: 'linkToken must be a string' })
  @IsNotEmpty({ message: 'linkToken is required' })
  linkToken!: string;
}
