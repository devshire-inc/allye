import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsOptional } from "class-validator";

/**
 * Query of `GET /api/kb/spaces/:space/activity` (KbSpaceActivityQuery). A plain value on purpose, like
 * the search query: the service parses it, so a malformed limit is 422 `KB_INVALID_CONTENT` (rule
 * `spaces.invalid_input`) and not the pipe's 400; declaring it lets `forbidNonWhitelisted` accept it.
 */
export class KbSpaceActivityQueryDto {
  @ApiPropertyOptional({ description: "1 to 50, default 20" })
  @IsOptional()
  limit?: unknown;
}
