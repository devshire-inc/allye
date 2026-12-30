import { ApiHideProperty, ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Allow, IsInt, IsOptional, IsString, Max, Min } from "class-validator";

/**
 * Query of `GET /api/kb/pages/:page/section` (KbSectionQuery). `path` is a repeated parameter (one
 * entry per heading level); values are interpreted by the service AFTER the read check (D-04).
 */
export class SectionQueryDto {
  @ApiPropertyOptional({ description: "Repeated: one entry per heading level", type: [String] })
  @IsOptional()
  path?: unknown;

  @ApiPropertyOptional({ description: "Zero-based index among identical paths" })
  @IsOptional()
  index?: unknown;
}

/** Body of `PUT /api/kb/pages/:page/section` (KbWriteSectionRequest). Shape rules are answered by the service. */
export class WriteSectionDto {
  @ApiProperty({ description: "Plain-text heading path, one entry per level", type: [String] })
  @Allow()
  path?: unknown;

  @ApiPropertyOptional({ description: "Zero-based index among identical paths" })
  @IsOptional()
  index?: unknown;

  @ApiProperty({ enum: ["replace", "append", "prepend"] })
  @Allow()
  mode?: unknown;

  @ApiProperty({ description: "Body text: everything after the heading line, no heading of the section's level or higher" })
  @IsString()
  text!: string;

  @ApiProperty({ description: "The revision the caller loaded" })
  @IsInt()
  @Min(1)
  @Max(2147483647)
  base_revision!: number;

  @ApiPropertyOptional({ description: "section_sha256 of the section read; required for a replace" })
  @IsOptional()
  @IsString()
  base_section_sha256?: string;

  @ApiPropertyOptional({ description: "Agent channel only: spec or task key, audit information (D-21)" })
  @IsOptional()
  mission_ref?: unknown;

  /** AC-37: a tenant id in the body is accepted and IGNORED (never forwarded). */
  @ApiHideProperty()
  @Allow()
  tenant_id?: unknown;
}
