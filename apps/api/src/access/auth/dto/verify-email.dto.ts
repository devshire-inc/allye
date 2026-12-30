import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';

export class VerifyEmailDto {
  @ApiProperty({
    description: 'Link token from the verification email',
    example: 'abc123def456ghi789'
  })
  @IsString({ message: 'linkToken must be a string' })
  @IsNotEmpty({ message: 'linkToken is required' })
  linkToken!: string;
}
