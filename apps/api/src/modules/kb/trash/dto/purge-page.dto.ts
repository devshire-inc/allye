import { ApiHideProperty, ApiProperty } from "@nestjs/swagger";
import { Allow, IsUUID } from "class-validator";

/**
 * Body of `POST /api/kb/pages/:page/purge` (KbPurgeRequest). Unlike the page references of the other
 * bodies, the batch id is validated here: a missing or malformed value is 400 `VALIDATION_FAILED`
 * before any lookup (ALY-158 AC-04). It must still equal the page's current batch (BR-03): a stale
 * value is the service's `KB_NOT_FOUND`.
 */
export class PurgePageDto {
  @ApiProperty({ description: "UUID of the page's current delete batch, as listed by the trash", format: "uuid" })
  @IsUUID()
  delete_batch_id!: string;

  /** AC-37: a tenant id in the body is accepted and IGNORED. */
  @ApiHideProperty()
  @Allow()
  tenant_id?: unknown;
}
