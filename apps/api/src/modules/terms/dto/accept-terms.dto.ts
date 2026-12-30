import { IsOptional, IsString } from "class-validator";

/**
 * Both fields are optional on purpose (BR-09): a missing version must reach TermsService.assertCurrentPayload and
 * answer 422 TERMS_NOT_ACCEPTED, never a generic 400 from the validation pipe.
 */
export class AcceptTermsDto {
  @IsOptional()
  @IsString()
  termsVersion?: string;

  @IsOptional()
  @IsString()
  privacyVersion?: string;
}
