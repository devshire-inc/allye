import { IsDefined, IsObject, IsString, Matches, MaxLength, MinLength } from "class-validator";
import { LIVE_HASH_PATTERN } from "./open-request.dto.js";

/**
 * POST /api/live/requests/:id/decision body (ALY-268.6). The global pipe rejects top-level unknown fields; `decision` is checked
 * by the service against the stored request (kind, bounds), which rejects unknown keys, "always" / "remember" / input edits.
 */
export class DecisionRequestDto {
  @IsString()
  @Matches(LIVE_HASH_PATTERN)
  hash!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(256)
  nonce!: string;

  @IsDefined()
  @IsObject()
  decision!: Record<string, unknown>;
}
