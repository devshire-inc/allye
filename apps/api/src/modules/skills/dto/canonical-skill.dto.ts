import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { ArrayMinSize, IsArray, IsIn, IsObject, IsOptional, IsString, MaxLength, ValidateNested } from "class-validator";

export class CanonicalSkillFileDto {
  @ApiProperty({ description: "Package-relative path" })
  @IsString()
  path!: string;

  @ApiProperty({ description: "UTF-8 file content; binary transport is base64-decoded by the caller before validation" })
  @IsString()
  bytes!: string;

  @ApiPropertyOptional({ enum: ["file", "symlink", "binary"] })
  @IsOptional()
  @IsIn(["file", "symlink", "binary"])
  kind?: "file" | "symlink" | "binary";
}

export class CanonicalSkillPackageDto {
  @ApiProperty({ example: "1.0" })
  @IsIn(["1.0"])
  contractVersion!: "1.0";

  @ApiProperty({ type: [CanonicalSkillFileDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CanonicalSkillFileDto)
  files!: CanonicalSkillFileDto[];

  @ApiPropertyOptional({ description: "SPDX or declared package license" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  license?: string;

  @ApiPropertyOptional({ type: Object })
  @IsOptional()
  @IsObject()
  origin?: Record<string, unknown>;

  @ApiPropertyOptional({ type: Object })
  @IsOptional()
  @IsObject()
  compatibility?: Record<string, unknown>;
}

/** Endpoint alias keeps OpenAPI names stable while sharing runtime validation. */
export class CanonicalSkillValidationDto extends CanonicalSkillPackageDto {}
