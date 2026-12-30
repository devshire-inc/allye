import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';
import { IsNewPassword } from '../../../common/validation/new-password.decorator.js';

export class ChangePasswordDto {
  @ApiProperty({ 
    description: 'Current user password', 
    example: 'CurrentPass@@123'
  })
  @IsString({ message: 'Current password must be a string' })
  @IsNotEmpty({ message: 'Current password is required' })
  currentPassword!: string;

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
