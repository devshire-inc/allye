import { ApiProperty } from "@nestjs/swagger";
import { IsString, Matches } from "class-validator";

/**
 * Body of POST /api/hook-pairings/exchange (D-04). A malformed code or verifier is the global pipe's
 * 400 VALIDATION_FAILED and touches no row (D-19); messages never echo the value.
 */
export class ExchangeHookPairingDto {
  @ApiProperty({ description: "alyp_ followed by 32 lowercase hexadecimal characters" })
  @IsString({ message: "pairingCode must be a string" })
  @Matches(/^alyp_[0-9a-f]{32}$/, { message: "pairingCode must be alyp_ followed by 32 lowercase hexadecimal characters" })
  pairingCode!: string;

  @ApiProperty({ description: "64 lowercase hexadecimal characters" })
  @IsString({ message: "verifier must be a string" })
  @Matches(/^[0-9a-f]{64}$/, { message: "verifier must be 64 lowercase hexadecimal characters" })
  verifier!: string;
}
