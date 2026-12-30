import { ApiHideProperty, ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Allow, IsOptional, IsString } from "class-validator";

/**
 * Body of `POST /api/kb/personal/capture` (KbCaptureRequest). Lengths are not decorated: the create
 * path answers `KB_LIMIT_EXCEEDED` naming the limit (title 200, content 500,000 characters).
 */
export class CaptureDto {
  @ApiPropertyOptional({ description: "Title of the note; omitted gives an untitled note" })
  @IsOptional()
  @IsString()
  title?: string;

  @ApiProperty({ description: "Markdown of the note (content rules apply)" })
  @IsString()
  content_md!: string;

  /** AC-37: a tenant id in the body is accepted and IGNORED. */
  @ApiHideProperty()
  @Allow()
  tenant_id?: unknown;
}
