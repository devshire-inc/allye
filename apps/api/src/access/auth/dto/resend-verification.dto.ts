import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty } from 'class-validator';

export class ResendVerificationDto {
  @ApiProperty({
    description: 'User email address to resend verification',
    example: 'user@company.com',
  })
  @IsEmail({}, { message: 'Email must be a valid format' })
  @IsNotEmpty({ message: 'Email is required' })
  email!: string;
}
