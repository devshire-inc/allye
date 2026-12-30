import { ApiProperty } from "@nestjs/swagger";
import { IsIn, IsString, Matches } from "class-validator";

/**
 * Client kinds a pairing accepts (D-04, ALY-351 D-01). The kind gives no right. A new one also needs a migration that
 * widens the client kind rules of hook_pairings and hook_credentials.
 */
export const HOOK_CLIENT_KINDS = ["claude-code", "codex", "opencode"] as const;

/**
 * Body of POST /api/hook-pairings (D-04). Validation messages name the field and never echo its value; the
 * global pipe (whitelist + forbidNonWhitelisted) answers 400 VALIDATION_FAILED for any other field.
 */
export class StartHookPairingDto {
  @ApiProperty({ description: "Lowercase hex SHA-256 of the verifier's ASCII text (64 characters)" })
  @IsString({ message: "challenge must be a string" })
  @Matches(/^[0-9a-f]{64}$/, { message: "challenge must be 64 lowercase hexadecimal characters" })
  challenge!: string;

  @ApiProperty({ description: "1 to 64 characters from A-Z, a-z, 0-9, space, dot, underscore and hyphen" })
  @IsString({ message: "deviceName must be a string" })
  @Matches(/^[A-Za-z0-9 ._-]{1,64}$/, { message: "deviceName must be 1 to 64 characters from A-Z a-z 0-9 space . _ -" })
  deviceName!: string;

  @ApiProperty({ enum: HOOK_CLIENT_KINDS })
  @IsIn(HOOK_CLIENT_KINDS, { message: `clientKind must be one of: ${HOOK_CLIENT_KINDS.join(", ")}` })
  clientKind!: (typeof HOOK_CLIENT_KINDS)[number];
}
