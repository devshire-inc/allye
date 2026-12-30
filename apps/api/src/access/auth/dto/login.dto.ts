import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class LoginDto {
  @ApiProperty({
    description: 'User email address',
    example: 'bento@company.com'
  })
  @IsEmail({}, { message: 'Email must be a valid format' })
  @IsNotEmpty({ message: 'Email is required' })
  email!: string;

  @ApiProperty({
    description: 'User password',
    example: 'Pass@@123',
    minLength: 8
  })
  @IsString({ message: 'Password must be a string' })
  @IsNotEmpty({ message: 'Password is required' })
  @MinLength(8, { message: 'Password must be at least 8 characters long' })
  password!: string;

  @ApiPropertyOptional({
    description: 'Link token of an invite. Only when no organization is open to the person, the answer is then { joinPass } instead of tokens',
  })
  @IsOptional()
  @IsString({ message: 'inviteLinkToken must be a string' })
  @MaxLength(512)
  inviteLinkToken?: string;
}
