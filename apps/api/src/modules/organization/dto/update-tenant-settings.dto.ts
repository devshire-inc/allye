import { ApiProperty } from "@nestjs/swagger";
import { IsOptional, IsBoolean } from "class-validator";

export class UpdateTenantSettingsDto {
  @ApiProperty({
    description: "Enable cascade status move for work item descendants",
    required: false,
  })
  @IsOptional()
  @IsBoolean()
  cascade_status_move?: boolean;
}
