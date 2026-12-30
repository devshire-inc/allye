import { ApiHideProperty, ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Allow, IsDefined, IsOptional, ValidateIf } from "class-validator";

/**
 * Body of `POST /api/kb/pages/:page/move` (KbMovePageRequest). Ids are plain values on purpose: a
 * malformed or unknown id is `KB_NOT_FOUND` from the resolver, never a 422 (AC-48). `parent` must be
 * present: `null` moves the page to the space root.
 */
export class MovePageDto {
  @ApiProperty({ description: "New parent page (UUID or short id); null moves the page to the space root", nullable: true })
  // `null` is a value (the root): the check runs only for a missing key.
  @ValidateIf((o: MovePageDto) => o.parent === undefined)
  @IsDefined()
  parent!: unknown;

  @ApiPropertyOptional({ description: "Sibling (UUID or short id) the page goes before" })
  @IsOptional()
  before?: unknown;

  @ApiPropertyOptional({ description: "Sibling (UUID or short id) the page goes after" })
  @IsOptional()
  after?: unknown;

  @ApiPropertyOptional({ description: "Agent channel only: spec or task key, audit information (D-21)" })
  @IsOptional()
  mission_ref?: unknown;

  /** AC-37: a tenant id in the body is accepted and IGNORED. */
  @ApiHideProperty()
  @Allow()
  tenant_id?: unknown;
}
