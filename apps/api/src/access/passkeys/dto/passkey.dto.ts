import { applyDecorators } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';

/** 1 to 60 characters without the spaces around them, on one line. */
const IsPasskeyName = () =>
  applyDecorators(
    ApiProperty({ minLength: 1, maxLength: 60, example: 'My phone' }),
    Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value)),
    IsString(),
    Length(1, 60),
    Matches(/^\P{Cc}*$/u, { message: 'name must not have control characters' }),
  );

export class PasskeyNameDto {
  @IsPasskeyName()
  name!: string;
}

/** Checked in PasskeyProofService, so every answer that proves nothing gets the same PASSKEY_INVALID. */
export class PasskeyAnswerDto {
  @ApiProperty({ type: String, description: 'The requestId of the options that the device answered' })
  @IsOptional()
  requestId?: unknown;

  @ApiProperty({ type: Object, description: 'The answer of the device, in the JSON form of WebAuthn' })
  @IsOptional()
  response?: unknown;
}

export class PasskeySignInDto extends PasskeyAnswerDto {
  @ApiPropertyOptional({ description: 'Link token of an invite, as in POST /auth/login' })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  inviteLinkToken?: string;
}

export class PasskeyRegistrationDto extends PasskeyAnswerDto {
  @IsPasskeyName()
  name!: string;
}
