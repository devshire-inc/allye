import { ApiProperty } from "@nestjs/swagger";
import { IsNotEmpty, IsString, MaxLength } from "class-validator";

/** Body of DELETE /api/account (ALY-245 D-90): the account email typed exactly, compared strictly by the service. */
export class DeleteAccountDto {
  @ApiProperty({ description: "The account email, typed exactly as registered", maxLength: 320 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(320)
  confirmEmail!: string;
}
