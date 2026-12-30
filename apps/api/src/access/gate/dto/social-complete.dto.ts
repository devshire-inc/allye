import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

/**
 * Body of POST /api/access/social/complete (ALY-247 D-21). Like RedeemDto, the terms fields are loosely typed on
 * purpose: TermsService.assertCurrentPayload answers 422 TERMS_NOT_ACCEPTED / 409 TERMS_VERSION_STALE with the current
 * versions in the body, which a strict validator (400) would hide. No email field: the intent owns it.
 */
export class SocialCompleteDto {
  @ApiProperty({ description: 'Opaque single-use intent returned by the social exchange (outcome terms_required).' })
  @IsString()
  @MinLength(1)
  @MaxLength(256)
  intent!: string;

  @ApiPropertyOptional({ description: 'Must be true (422 TERMS_NOT_ACCEPTED).' })
  @IsOptional()
  acceptedTerms?: unknown;

  @ApiPropertyOptional({ description: 'Terms version shown to the user (409 TERMS_VERSION_STALE when not current).' })
  @IsOptional()
  termsVersion?: unknown;

  @ApiPropertyOptional({ description: 'Privacy Policy version shown to the user (409 TERMS_VERSION_STALE when not current).' })
  @IsOptional()
  privacyVersion?: unknown;

  @ApiPropertyOptional({ description: 'Display name; defaults to the name offered by the intent.', example: 'Jane Doe' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(100)
  name?: string;
}
