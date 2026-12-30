import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';

const TOTP_CODE = /^\d{6}$/;

export class MfaTicketDto {
  @ApiProperty({ description: 'Opaque MFA ticket from login, setup-session or sudo-start' })
  @IsString({ message: 'mfaTicket must be a string' })
  @IsNotEmpty({ message: 'mfaTicket is required' })
  @MaxLength(200)
  mfaTicket!: string;
}

export class MfaVerifyEnrollmentDto extends MfaTicketDto {
  @ApiProperty({ description: 'Factor id returned by enroll' })
  @IsUUID()
  factorId!: string;

  @ApiProperty({ description: '6-digit TOTP code', example: '123456' })
  @IsString()
  @Matches(TOTP_CODE, { message: 'code must be 6 digits' })
  code!: string;
}

export class MfaVerifyDto extends MfaTicketDto {
  @ApiPropertyOptional({ description: 'Verified factor id; defaults to the user TOTP factor' })
  @IsOptional()
  @IsUUID()
  factorId?: string;

  @ApiProperty({ description: '6-digit TOTP code', example: '123456' })
  @IsString()
  @Matches(TOTP_CODE, { message: 'code must be 6 digits' })
  code!: string;
}

export class MfaUnenrollDto {
  @ApiPropertyOptional({ description: 'Opaque MFA ticket (or send header x-mfa-ticket)' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  mfaTicket?: string;
}
