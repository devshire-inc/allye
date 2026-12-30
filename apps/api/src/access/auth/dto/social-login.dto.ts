import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';

export class SocialLoginDto {
  @ApiProperty({
    description: 'Supabase access token obtained from OAuth callback',
    example: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...',
  })
  @IsString({ message: 'supabaseAccessToken must be a string' })
  @IsNotEmpty({ message: 'supabaseAccessToken is required' })
  supabaseAccessToken!: string;
}
