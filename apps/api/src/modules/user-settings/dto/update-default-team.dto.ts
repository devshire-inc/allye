import { IsUUID, ValidateIf } from "class-validator";
import { ApiProperty } from "@nestjs/swagger";

/** ALY-15 D-02: body of PUT /user-settings/default-team. `team_id` is required; null clears the default. */
export class UpdateDefaultTeamDto {
  @ApiProperty({
    description: "Team to use as the default in the current tenant, or null to clear it",
    type: String,
    format: "uuid",
    nullable: true,
    example: "9b2f6a52-5c1e-4a63-9a3f-1c2d3e4f5a6b",
  })
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  team_id!: string | null;
}
