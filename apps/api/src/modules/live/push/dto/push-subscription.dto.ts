import { IsDefined, IsObject, IsOptional, IsString, MaxLength, MinLength } from "class-validator";
import { PUSH_ENDPOINT_MAX_LENGTH } from "../endpoint-guard.js";

/**
 * Push subscription bodies (ALY-268.9). The class only bounds the types; every rule of AC-22 (https, allow-list, port, userinfo,
 * key lengths, DNS) is enforced by endpoint-guard.ts and answers invalid_subscription.
 */
export class PushSubscribeDto {
  @IsString()
  @MinLength(1)
  @MaxLength(PUSH_ENDPOINT_MAX_LENGTH)
  endpoint!: string;

  @IsDefined()
  @IsObject()
  keys!: Record<string, unknown>;
}

export class PushUnsubscribeDto {
  @IsString()
  @MinLength(1)
  @MaxLength(PUSH_ENDPOINT_MAX_LENGTH)
  endpoint!: string;

  /** Accepted because the browser's subscription JSON carries it; ignored (the endpoint identifies the subscription). */
  @IsOptional()
  @IsObject()
  keys?: Record<string, unknown>;
}
