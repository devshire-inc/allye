import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsOptional, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { isPasswordsEnded } from '../../auth-bridge/auth-bridge.config.js';
import { IsNewPassword } from '../../../common/validation/new-password.decorator.js';

/**
 * Body of POST /api/access/redeem (ALY-243 D-21). `acceptedTerms`, `termsVersion` and `privacyVersion` are
 * deliberately loosely typed: the terms contract answers 422 TERMS_NOT_ACCEPTED / 409 TERMS_VERSION_STALE (with the
 * current versions in the body), which a strict class-validator rule (400) would hide. TermsService.assertCurrentPayload
 * decides. `@IsOptional()` only marks the property as known to the whitelist pipe. No email field: the entry owns it.
 */
export class RedeemDto {
  @ApiProperty({ description: 'Access link token taken from the create-account URL fragment.' })
  @IsString()
  @MinLength(1)
  @MaxLength(512)
  linkToken!: string;

  @ApiProperty({ description: 'Full name of the new user.', example: 'Jane Doe' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;

  @ApiProperty({
    description: 'Account password, at most 72 bytes in UTF-8 (sent to the identity provider only). Not needed and ignored while AUTH_PASSWORDS_ENDED is on.',
    example: 'senha1234',
    minLength: 8,
    maxLength: 72,
  })
  @ValidateIf(() => !isPasswordsEnded())
  @IsString()
  @IsNotEmpty()
  @IsNewPassword()
  password?: string;

  @ApiPropertyOptional({ description: 'Must be true. Checked by the terms contract (422 TERMS_NOT_ACCEPTED).' })
  @IsOptional()
  acceptedTerms?: unknown;

  @ApiPropertyOptional({ description: 'Terms version shown to the user. Must be current (409 TERMS_VERSION_STALE).' })
  @IsOptional()
  termsVersion?: unknown;

  @ApiPropertyOptional({ description: 'Privacy Policy version shown to the user. Must be current (409 TERMS_VERSION_STALE).' })
  @IsOptional()
  privacyVersion?: unknown;
}
