import { ApiHideProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Allow, IsOptional } from "class-validator";

/**
 * Body of `POST /api/kb/pages/:page/attachments/upload-url` (KbUploadUrlRequest). Values are plain
 * on purpose: the service validates shape, type and size with `KB_INVALID_CONTENT` or
 * `KB_LIMIT_EXCEEDED`, after the authorization order of D-04 (a validation pipe error would answer
 * before the page is resolved and could echo values).
 */
export class UploadUrlDto {
  @ApiPropertyOptional({ description: "Display name; sanitized by the server, never part of a storage key" })
  @IsOptional()
  filename?: unknown;

  @ApiPropertyOptional({ description: "image/png, image/jpeg, image/webp, image/gif, application/pdf, text/plain or text/csv" })
  @IsOptional()
  mime_type?: unknown;

  @ApiPropertyOptional({ description: "Declared size in bytes; the object is verified against it" })
  @IsOptional()
  size_bytes?: unknown;

  /** AC-37: a tenant id in the body is accepted and IGNORED. */
  @ApiHideProperty()
  @Allow()
  tenant_id?: unknown;
}
