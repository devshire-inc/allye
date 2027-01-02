import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';

export class AskCodeDto {
  @ApiProperty({ example: 'jane@example.com' })
  @IsEmail({}, { message: 'Email must be a valid format' })
  email!: string;

  /** Checked in ChallengeService, so every token that proves nothing gets the same CHALLENGE_FAILED. */
  @ApiPropertyOptional({ type: String, description: 'Token of the human check of GET /auth/challenge; ignored where there is none' })
  @IsOptional()
  challengeToken?: unknown;
}

/** Shape is checked in the service, so every code that is not right gets the same CODE_INVALID. */
export class ConfirmCodeDto {
  @ApiProperty({ description: 'The requestId of the request for this code' })
  @IsString()
  @MaxLength(256)
  requestId!: string;

  @ApiProperty({ description: 'The 8 digits of the mail', example: '01234567' })
  @IsString()
  @MaxLength(64)
  code!: string;
}

export class VerifyCodeDto extends ConfirmCodeDto {
  @ApiPropertyOptional({ description: 'Link token of an invite, as in POST /auth/login' })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  inviteLinkToken?: string;

  @ApiPropertyOptional({
    description: 'PKCE S256 challenge (43 base64url characters) of an app that goes on with POST /auth/oauth/exchange. The answer is then { code } and no session',
  })
  // null too: a client that asked for a one-time code must never get a session
  @ValidateIf((body: VerifyCodeDto) => body.codeChallenge !== undefined)
  @IsString()
  @MaxLength(256)
  codeChallenge?: string;
}
