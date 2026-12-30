import { HttpException } from "@nestjs/common";
import { PRIVACY_VERSION, TERMS_VERSION } from "../../config/terms-versions.js";

/** The ONE error contract of the terms gate (BR-09): both bodies carry the CURRENT versions. */
const MESSAGE = "Accept the Terms of Use and Privacy Policy to continue.";

function body(statusCode: number, code: string) {
  return { statusCode, code, message: MESSAGE, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION };
}

export function termsNotAcceptedError(): HttpException {
  return new HttpException(body(422, "TERMS_NOT_ACCEPTED"), 422);
}

export function termsVersionStaleError(): HttpException {
  return new HttpException(body(409, "TERMS_VERSION_STALE"), 409);
}
