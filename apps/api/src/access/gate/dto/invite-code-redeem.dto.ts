import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsString, MaxLength, MinLength } from 'class-validator';

/** Body of POST /api/access/invite-code/redeem. The code is matched case- and dash-insensitively by the service. */
export class InviteCodeRedeemDto {
  @ApiProperty({ example: 'ABCD-EFGH-JKMN', description: 'Invite code (12 Crockford base32 characters, dashes optional).' })
  @IsString()
  @MinLength(1)
  @MaxLength(32)
  code!: string;

  @ApiProperty({ example: 'invitee@example.com' })
  @IsEmail()
  @MaxLength(254)
  email!: string;
}
