import { verify, type KeyObject } from "node:crypto";
import { MAX_WHOLE_NUMBER, type BillingSettings } from "../../config/billing.js";

/** A checked statement of the billing service (D-142). Only `verifyEntitlementStatement` makes one. */
export interface EntitlementStatement {
  organization: string;
  revision: number;
  /** The generation configured for the key that signed. */
  generation: number;
  issuedAt: Date;
  /** Last time the service read the state from the payment provider. */
  checkedAt: Date;
  plan: "team" | "none";
  /** A subscription exists that is not over. */
  live: boolean;
  interval: "month" | "year" | null;
  seats: number | null;
  periodEndsAt: Date | null;
  cancelsAt: Date | null;
  pastDue: boolean;
  graceStartedAt: Date | null;
  readOnlyAt: Date | null;
  reason: "payment_failed" | "cancelled" | null;
  /** The signed text itself. A secret: never logged, never exported. */
  statement: string;
}

export type StatementFault = "form" | "header" | "key" | "signature" | "claims" | "address" | "time" | "organization";

/** The statement is not valid; `fault` says why in one word, without any of its content. */
export class InvalidStatementError extends Error {
  constructor(readonly fault: StatementFault) {
    super(`The entitlement statement is not valid: ${fault}`);
  }
}

export const STATEMENT_TYPE = "allye-entitlement+jwt";
const ALGORITHM = "EdDSA";
/** A header that brings or names its own key, or asks for rules this check does not know. */
const REFUSED_HEADERS = ["crit", "jwk", "jku", "x5c", "x5u"] as const;
const SIGNATURE_BYTES = 64;
const MAX_LIFE_SECONDS = 600;
const CLOCK_DIFFERENCE_SECONDS = 60;
const DATE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,9})?Z$/;

/** True when `signature` is the Ed25519 signature of `text` under `key`. */
export function hasValidSignature(text: string, signature: Buffer, key: KeyObject): boolean {
  return signature.length === SIGNATURE_BYTES && verify(null, Buffer.from(text, "ascii"), key, signature);
}

/**
 * Checks form, header, signature, claims, addresses and time, in this order, and throws `InvalidStatementError` for the first that is
 * wrong. `organization` is the one that was asked for, when the statement came inside an answer.
 */
export function verifyEntitlementStatement(
  statement: unknown,
  settings: Pick<BillingSettings, "url" | "apiOrigin" | "statementKeys">,
  now: Date = new Date(),
  organization?: string,
): EntitlementStatement {
  const fail = (fault: StatementFault): never => {
    throw new InvalidStatementError(fault);
  };
  if (typeof statement !== "string") return fail("form");
  const parts = statement.split(".");
  if (parts.length !== 3) return fail("form");
  const [header, payload, signature] = parts.map(decodePart);
  if (!header || !payload || !signature) return fail("form");

  const head = parseObject(header);
  if (!head || head.alg !== ALGORITHM || head.typ !== STATEMENT_TYPE || typeof head.kid !== "string") return fail("header");
  if (REFUSED_HEADERS.some((name) => Object.hasOwn(head, name))) return fail("header");
  const known = settings.statementKeys.get(head.kid);
  if (!known) return fail("key");
  if (!hasValidSignature(`${parts[0]}.${parts[1]}`, signature, known.key)) return fail("signature");

  const claims = parseObject(payload);
  if (!claims) return fail("claims");
  const wrongClaim = (): never => fail("claims");
  const text = (name: string): string => {
    const value = claims[name];
    return typeof value === "string" && value !== "" && value.length <= 200 ? value : wrongClaim();
  };
  const whole = (name: string, min: number): number => {
    const value = claims[name];
    return typeof value === "number" && Number.isInteger(value) && value >= min && value <= MAX_WHOLE_NUMBER ? value : wrongClaim();
  };
  const seconds = (name: string): number => {
    const value = claims[name];
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : wrongClaim();
  };
  const flag = (name: string): boolean => {
    const value = claims[name];
    return typeof value === "boolean" ? value : wrongClaim();
  };
  const date = (name: string): Date => parseDate(claims[name]) ?? wrongClaim();
  // null is a value; a claim that is not there is not
  const orNull = <T>(name: string, one: (name: string) => T): T | null => (claims[name] === null ? null : one(name));
  const oneOf = <T extends string>(name: string, values: readonly T[]): T => values.find((value) => value === claims[name]) ?? wrongClaim();

  const plan = oneOf("plan", ["team", "none"]);
  const interval = (name: string) => oneOf(name, ["month", "year"]);
  const issued = seconds("iat");
  const expires = seconds("exp");
  const issuer = text("iss");
  const audience = text("aud");
  text("jti");
  const checked: EntitlementStatement = {
    organization: text("organization"),
    revision: whole("revision", 0),
    generation: whole("generation", 1) === known.generation ? known.generation : wrongClaim(),
    issuedAt: new Date(issued * 1000),
    checkedAt: date("checkedAt"),
    plan,
    live: flag("live"),
    interval: plan === "team" ? interval("interval") : orNull("interval", interval),
    seats: plan === "team" ? whole("seats", 1) : orNull("seats", (name) => whole(name, 0)),
    periodEndsAt: orNull("periodEndsAt", date),
    cancelsAt: orNull("cancelsAt", date),
    pastDue: flag("pastDue"),
    graceStartedAt: orNull("graceStartedAt", date),
    readOnlyAt: orNull("readOnlyAt", date),
    reason: orNull("reason", (name) => oneOf(name, ["payment_failed", "cancelled"])),
    statement,
  };
  if (issuer !== settings.url || audience !== settings.apiOrigin) return fail("address");
  const current = now.getTime() / 1000;
  const lifeIsWrong = expires < issued || expires - issued > MAX_LIFE_SECONDS;
  if (lifeIsWrong || issued > current + CLOCK_DIFFERENCE_SECONDS || expires < current - CLOCK_DIFFERENCE_SECONDS) return fail("time");
  if (organization !== undefined && checked.organization !== organization) return fail("organization");
  return checked;
}

/** Node skips what is not base64url, so a part counts only when encoding its bytes again gives the same text. */
function decodePart(part: string): Buffer | null {
  const bytes = Buffer.from(part, "base64url");
  return bytes.length > 0 && bytes.toString("base64url") === part ? bytes : null;
}

function parseObject(bytes: Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** An ISO 8601 date in UTC that exists in the calendar, else null. */
function parseDate(value: unknown): Date | null {
  const match = typeof value === "string" ? DATE.exec(value) : null;
  if (!match) return null;
  const date = new Date(`${match[1]}${(match[2] ?? ".000").slice(0, 4).padEnd(4, "0")}Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(match[1]) ? date : null;
}
