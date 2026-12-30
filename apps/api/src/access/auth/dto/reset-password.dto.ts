import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';
import { IsNewPassword } from '../../../common/validation/new-password.decorator.js';

export class ResetPasswordDto {
  @ApiProperty({
    description: 'Link token from the recovery email',
    example: 'abc123def456ghi789'
  })
  @IsString({ message: 'linkToken must be a string' })
  @IsNotEmpty({ message: 'linkToken is required' })
  linkToken!: string;

  @ApiProperty({
    description: 'New user password (at most 72 bytes in UTF-8)',
    example: 'NewPass@@123',
    minLength: 8,
    maxLength: 72
  })
  @IsString({ message: 'New password must be a string' })
  @IsNotEmpty({ message: 'New password is required' })
  @IsNewPassword()
  newPassword!: string;
}
