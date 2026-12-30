import { ApiHideProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Allow, IsOptional } from "class-validator";

/**
 * Body of `POST /api/kb/pages/:page/attachments/sign` (KbSignBatchRequest). The value is plain on
 * purpose: the service validates it after the page is authorized (D-04), so a pipe error never
 * answers before authorization or echoes a value.
 */
export class SignBatchDto {
  @ApiPropertyOptional({ description: "At most 50 attachment ids of the one page" })
  @IsOptional()
  attachment_ids?: unknown;

  /** AC-37: a tenant id in the body is accepted and IGNORED (never forwarded). */
  @ApiHideProperty()
  @Allow()
  tenant_id?: unknown;
}
