import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsInt, IsNotEmpty, IsOptional, IsString, MaxLength, Min } from "class-validator";
import { Trim } from "../../projects/shared/query-transforms.js";

export class CreateEpicDto {
  @ApiProperty({ description: "Project UUID or key" })
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  project_id!: string;

  @ApiProperty({ maxLength: 300 })
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  title!: string;

  @ApiPropertyOptional({ description: "Markdown: goal, scope, out of scope, success metrics" })
  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  position?: number;
}
