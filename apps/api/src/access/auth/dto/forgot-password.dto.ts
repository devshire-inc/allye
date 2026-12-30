import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty } from 'class-validator';

export class ForgotPasswordDto {
  @ApiProperty({
    description: 'User email address for password recovery',
    example: 'bento@company.com'
  })
  @IsEmail({}, { message: 'Email must be a valid format' })
  @IsNotEmpty({ message: 'Email is required' })
  email!: string;
}
