import { ApiHideProperty, ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Allow, IsOptional, IsString } from "class-validator";

/**
 * Body of `POST /api/kb/pages` (KbCreatePageRequest). Ids are plain values on purpose: no `@IsUUID`
 * and no parse pipe, a malformed page id is answered `KB_NOT_FOUND` by the resolver, never 422
 * (AC-48). Lengths are not decorated either: the service answers `KB_LIMIT_EXCEEDED` naming the limit.
 */
export class CreatePageDto {
  @ApiProperty({ description: "Space id, project key, `_company` or `~me`" })
  @IsString()
  space!: string;

  @ApiPropertyOptional({ description: "Parent page: UUID or short id; omitted or null creates a root page", nullable: true })
  @IsOptional()
  parent?: unknown;

  @ApiProperty()
  @IsString()
  title!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  content_md?: string;

  @ApiPropertyOptional({ description: "Sibling (UUID or short id) the new page goes before" })
  @IsOptional()
  before?: unknown;

  @ApiPropertyOptional({ description: "Sibling (UUID or short id) the new page goes after" })
  @IsOptional()
  after?: unknown;

  @ApiPropertyOptional({ description: "Agent channel only: spec or task key, audit information (D-21)" })
  @IsOptional()
  mission_ref?: unknown;

  /**
   * AC-37: a tenant id in the body is accepted and IGNORED (never forwarded; the tenant is the
   * caller's). Every other unknown field stays a VALIDATION_FAILED.
   */
  @ApiHideProperty()
  @Allow()
  tenant_id?: unknown;
}
