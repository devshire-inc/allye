import { ApiProperty } from "@nestjs/swagger";
import { IsBoolean } from "class-validator";

export class UpdateMfaDto {
  @ApiProperty({
    description: "Whether MFA is required for all tenant users",
  })
  @IsBoolean()
  mfa_required!: boolean;
}
