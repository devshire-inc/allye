import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsNotEmpty, IsOptional, IsString, IsUrl, MaxLength } from "class-validator";
import { Trim } from "../shared/query-transforms.js";

export class CreateProjectAppDto {
  @ApiProperty({ maxLength: 120, example: "allye-api" })
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  @ApiPropertyOptional({ example: "https://github.com/acme/allye-api" })
  @IsOptional()
  @IsUrl()
  repository_url?: string | null;

  @ApiPropertyOptional({ maxLength: 120, example: "main" })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  default_branch?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string | null;
}
