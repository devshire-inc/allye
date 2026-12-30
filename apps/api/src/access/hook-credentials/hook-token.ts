import { createHash, randomBytes } from "node:crypto";

/**
 * Hook credential and pairing secrets (ALY-193 D-04, D-12). Only their SHA-256 hex is ever stored; the
 * plaintext exists only in the start (code) and exchange (token) responses and is never logged.
 */
export const HOOK_TOKEN_PREFIX = "alyh_";
export const HOOK_PAIRING_CODE_PREFIX = "alyp_";

/** Exactly one `Authorization` value of this form is a hook bearer (BR-04): scheme case-insensitive, one space. */
export const HOOK_BEARER_RE = /^Bearer alyh_[A-Za-z0-9_-]{43}$/i;

/** The two server-assigned scopes of every credential (D-02); clients never choose them. */
export const HOOK_CREDENTIAL_SCOPES: readonly string[] = ["memories:preferences:read", "agent_runs:write"];

/** `alyh_` + 43 base64url characters (256 random bits). */
export function generateHookToken(): string {
  return `${HOOK_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

/** `alyp_` + 32 lowercase hex characters (128 random bits). */
export function generatePairingCode(): string {
  return `${HOOK_PAIRING_CODE_PREFIX}${randomBytes(16).toString("hex")}`;
}

/** Lowercase hex SHA-256 of the UTF-8 text. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
