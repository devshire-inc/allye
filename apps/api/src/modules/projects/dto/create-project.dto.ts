import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsNotEmpty, IsOptional, IsString, IsUUID, Matches, MaxLength } from "class-validator";
import { PROJECT_KEY_REGEX } from "../shared/id-or-key.js";
import { ToUpperTrim, Trim } from "../shared/query-transforms.js";

export class CreateProjectDto {
  @ApiPropertyOptional({ description: "Team that owns the project (defaults to the active team)" })
  @IsOptional()
  @IsUUID()
  team_id?: string;

  @ApiProperty({ maxLength: 120 })
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  @ApiProperty({ description: "Immutable key prefix, uppercased (e.g. ALY)", example: "ALY" })
  @ToUpperTrim()
  @IsString()
  @Matches(PROJECT_KEY_REGEX, {
    message: "key must start with a letter and contain 2-10 uppercase letters or digits (e.g. ALY)",
  })
  key!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;
}
