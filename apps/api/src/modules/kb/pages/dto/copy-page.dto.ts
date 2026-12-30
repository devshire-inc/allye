import { ApiHideProperty, ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Allow, IsOptional, IsString } from "class-validator";

/**
 * Body of `POST /api/kb/pages/:page/copy` (KbCopyPageRequest). Ids are plain values on purpose: a
 * malformed or foreign space or parent is `KB_NOT_FOUND`, never a 422 (AC-48).
 */
export class CopyPageDto {
  @ApiProperty({ description: "Target space UUID or `~me`" })
  @IsString()
  space!: string;

  @ApiPropertyOptional({ description: "Parent page in the target space: UUID or short id; omitted or null copies to the root", nullable: true })
  @IsOptional()
  parent?: unknown;

  /** AC-37: a tenant id in the body is accepted and IGNORED. */
  @ApiHideProperty()
  @Allow()
  tenant_id?: unknown;
}
