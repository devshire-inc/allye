import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

/** Body of POST /api/access/link/inspect: the token from the URL fragment (32 random bytes = 43 base64url chars). */
export class InspectLinkDto {
  @ApiProperty({ description: 'Access link token taken from the create-account URL fragment.' })
  @IsString()
  @MinLength(1)
  @MaxLength(512)
  linkToken!: string;
}
