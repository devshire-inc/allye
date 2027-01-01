import { IsBoolean, IsOptional, IsString, IsNotEmpty, MaxLength, ValidateIf } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { isPasswordsEnded } from '../../auth-bridge/auth-bridge.config.js';
import { IsNewPassword } from '../../../common/validation/new-password.decorator.js';

export class AcceptInviteDto {
  @ApiProperty({
    description: 'Link token from the invite email',
    example: 'abc123def456...'
  })
  @IsString({ message: 'linkToken must be a string' })
  @IsNotEmpty({ message: 'linkToken is required' })
  linkToken!: string;

  @ApiPropertyOptional({
    description: 'Optional password (at most 72 bytes in UTF-8), never with a joinPass. Ignored while AUTH_PASSWORDS_ENDED is on',
    example: 'Password123!',
    minLength: 8,
    maxLength: 72
  })
  @ValidateIf((body: AcceptInviteDto) => body.password != null && !isPasswordsEnded())
  @IsString()
  @IsNotEmpty()
  @IsNewPassword()
  password?: string;

  @ApiPropertyOptional({
    description: 'One-time pass of a sign-in that found no open organization (POST /auth/login). Joins without password and terms',
  })
  @IsOptional()
  @IsString()
  @MaxLength(256)
  joinPass?: string;

  @ApiPropertyOptional({
    description: 'Accepts the Terms of Use and Privacy Policy. Required: its absence answers 422 TERMS_NOT_ACCEPTED',
    example: true,
  })
  @IsOptional()
  @IsBoolean()
  acceptedTerms?: boolean;

  @ApiPropertyOptional({
    description: 'Terms of Use version shown to the user (GET /legal/versions). A stale value answers 409 TERMS_VERSION_STALE',
    example: '2026-12-30',
  })
  @IsOptional()
  @IsString()
  termsVersion?: string;

  @ApiPropertyOptional({
    description: 'Privacy Policy version shown to the user (GET /legal/versions)',
    example: '2026-12-30',
  })
  @IsOptional()
  @IsString()
  privacyVersion?: string;
}
