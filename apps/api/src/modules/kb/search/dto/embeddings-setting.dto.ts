import { ApiProperty } from "@nestjs/swagger";
import { IsBoolean } from "class-validator";

/** Body of `PUT /api/kb/settings/embeddings` (KbEmbeddingsSettingRequest). A non-boolean is VALIDATION_FAILED. */
export class KbEmbeddingsSettingDto {
  @ApiProperty({ description: "`false` stops every embedding call for the tenant and nulls its stored vectors" })
  @IsBoolean()
  enabled!: boolean;
}
