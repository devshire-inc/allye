import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/** Shape is checked in the service so every failure is the same OAUTH_CODE_INVALID (BR-08). */
export class OAuthExchangeDto {
  @ApiProperty({ description: 'The one-time code from the callback redirect' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  code!: string;

  @ApiProperty({ description: 'The PKCE code_verifier whose S256 challenge was sent to /auth/oauth/:provider/start' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  codeVerifier!: string;

  @ApiPropertyOptional({ description: 'Link token of an invite, as in POST /auth/login' })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  inviteLinkToken?: string;
}

/** The access link goes in the body, never in a URL (ALY-247 D-21). */
export class OAuthStartWithLinkDto {
  @ApiProperty({ description: 'The access link token from the create-account URL fragment' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  linkToken!: string;
}
