import { ApiHideProperty, ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Allow, IsInt, IsOptional, IsString, Max, Min } from "class-validator";

/**
 * Query of `GET /api/kb/pages/:page/versions` (KbVersionListQuery). Values are plain strings and are
 * interpreted by the service AFTER the read check (D-04): a malformed cursor is KB_NOT_FOUND, an
 * unusable limit falls back to the default.
 */
export class ListVersionsQueryDto {
  @ApiPropertyOptional({ description: "1 to 100, default 50" })
  @IsOptional()
  limit?: unknown;

  @ApiPropertyOptional({ description: "`next_cursor` of the previous page" })
  @IsOptional()
  cursor?: unknown;
}

/** Query of `GET /api/kb/pages/:page/diff` (KbDiffQuery): version numbers of the same page. */
export class DiffQueryDto {
  @ApiPropertyOptional({ description: "Version number of the older side" })
  @IsOptional()
  from?: unknown;

  @ApiPropertyOptional({ description: "Version number of the newer side" })
  @IsOptional()
  to?: unknown;
}

/** Body of `POST /api/kb/pages/:page/versions/:version/restore` (KbRestoreVersionRequest); the body may be omitted. */
export class RestoreVersionDto {
  @ApiPropertyOptional({ description: "Revision the caller saw; a mismatch answers KB_STALE_REVISION" })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2147483647)
  base_revision?: number;

  /** AC-37: a tenant id in the body is accepted and IGNORED (never forwarded). */
  @ApiHideProperty()
  @Allow()
  tenant_id?: unknown;
}

/**
 * Body of `PUT /api/kb/pages/:page` (KbSavePageRequest). Only types are checked here; lengths, the
 * agent hash requirement and the revision rules are answered by the service with the kb error codes.
 */
export class SavePageDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  title?: string;

  @ApiPropertyOptional({ description: "The title the caller loaded; a stale save keeps the current title without it" })
  @IsOptional()
  @IsString()
  base_title?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  content_md?: string;

  @ApiProperty({ description: "The revision the caller loaded" })
  @IsInt()
  @Min(1)
  @Max(2147483647)
  base_revision!: number;

  @ApiPropertyOptional({ description: "The content of `base_revision`, needed to merge a stale save" })
  @IsOptional()
  @IsString()
  base_md?: string;

  @ApiPropertyOptional({ description: "content_sha256 of the page read; required for an agent whole-page write" })
  @IsOptional()
  @IsString()
  base_content_sha256?: string;

  @ApiPropertyOptional({ description: "Agent channel only: spec or task key, audit information (D-21)" })
  @IsOptional()
  mission_ref?: unknown;

  /** AC-37: a tenant id in the body is accepted and IGNORED (never forwarded). */
  @ApiHideProperty()
  @Allow()
  tenant_id?: unknown;
}

/**
 * Body of `POST /api/kb/pages/:page/redact` (KbRedactRequest). `text` is deliberately untyped here: its
 * shape and length are checked by the service AFTER authorization (D-04) with content-free kb errors, and
 * no validation message of the pipe can carry the value. A tenant id in the body is accepted and IGNORED (AC-37).
 */
export class RedactDto {
  @ApiPropertyOptional({ description: "The string to remove from the page and every version: 8 to 1,000 characters, never logged or echoed" })
  @IsOptional()
  text?: unknown;

  @ApiHideProperty()
  @Allow()
  tenant_id?: unknown;
}
