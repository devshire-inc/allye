import { HttpException, HttpStatus } from "@nestjs/common";

/**
 * Error codes of the hook credential paths (ALY-193 D-27). Every body is `{ code, message }`, the shape of the
 * identity bodies (USER_INACTIVE, TENANT_INACTIVE) and of AuthBoundaryError, which the global filter passes
 * through unchanged as `error.message`. Messages are fixed: they never carry a token, code, verifier,
 * challenge, hash or id, so two refusals of the same kind have the same body.
 */
export const HOOK_ERRORS = {
  HOOK_CREDENTIAL_INVALID: {
    status: HttpStatus.UNAUTHORIZED,
    message: "This device's Allye hook credential is invalid, expired or revoked; pair again.",
  },
  MEMBERSHIP_INACTIVE: {
    status: HttpStatus.UNAUTHORIZED,
    message: "Your membership in this organization is not active. Contact your organization administrator.",
  },
  HOOK_CREDENTIAL_ROUTE_FORBIDDEN: {
    status: HttpStatus.FORBIDDEN,
    message: "This credential cannot call this route.",
  },
  HOOK_CREDENTIAL_TENANT_FIXED: {
    status: HttpStatus.FORBIDDEN,
    message: "This credential is bound to one organization.",
  },
  HOOK_CREDENTIAL_REQUIRED: {
    status: HttpStatus.FORBIDDEN,
    message: "This route accepts only a paired device credential.",
  },
  HOOK_PAIRING_MCP_ONLY: {
    status: HttpStatus.FORBIDDEN,
    message: "Start pairing from the Allye MCP connected through OAuth.",
  },
  HOOK_PAIRING_INVALID: {
    status: HttpStatus.BAD_REQUEST,
    message: "This pairing code is invalid or expired; start a new pairing.",
  },
} as const;

export type HookErrorCode = keyof typeof HOOK_ERRORS;

export class HookCredentialError extends HttpException {
  readonly code: HookErrorCode;

  constructor(code: HookErrorCode) {
    super({ code, message: HOOK_ERRORS[code].message }, HOOK_ERRORS[code].status);
    this.code = code;
  }
}

export function hookCredentialInvalid(): HookCredentialError {
  return new HookCredentialError("HOOK_CREDENTIAL_INVALID");
}

export function membershipInactive(): HookCredentialError {
  return new HookCredentialError("MEMBERSHIP_INACTIVE");
}

export function hookRouteForbidden(): HookCredentialError {
  return new HookCredentialError("HOOK_CREDENTIAL_ROUTE_FORBIDDEN");
}

/** The agent runs ingest is hook-only (ALY-201 D-10): a JWT or PAT caller is refused with this code. */
export function hookCredentialRequired(): HookCredentialError {
  return new HookCredentialError("HOOK_CREDENTIAL_REQUIRED");
}

export function hookTenantFixed(): HookCredentialError {
  return new HookCredentialError("HOOK_CREDENTIAL_TENANT_FIXED");
}

export function hookPairingMcpOnly(): HookCredentialError {
  return new HookCredentialError("HOOK_PAIRING_MCP_ONLY");
}

/** The ONE body of every well-formed exchange that redeems nothing (D-19); the reason goes to the log only. */
export function hookPairingInvalid(): HookCredentialError {
  return new HookCredentialError("HOOK_PAIRING_INVALID");
}
