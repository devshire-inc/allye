import { createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { getOAuthIssuerOrigin } from "../modules/oauth/oauth.config.js";
import { readDeploymentMode, type DeploymentMode } from "./deployment.js";

/** Injection token of the billing settings, read once at start; `null` when this server has no billing. */
export const BILLING_SETTINGS = "BILLING_SETTINGS_TOKEN";

export interface StatementKey {
  generation: number;
  key: KeyObject;
}

export interface BillingConnection {
  /** Origin of the billing service: the issuer of its statements and the only address the API calls. */
  url: string;
  /** The key that signs the requests of this server. It can ask, never state. */
  requestKey: { kid: string; key: KeyObject };
  /** Public keys of the billing service by `kid`. Their generation counts from here, never from a statement alone. */
  statementKeys: ReadonlyMap<string, StatementKey>;
  /** `false` stops refusing writes without touching any stored state. */
  enforceReadOnly: boolean;
}

export interface BillingSettings extends BillingConnection {
  /** Origin of this API: the audience of every statement and the issuer of every request. */
  apiOrigin: string;
}

/** The largest whole number the table stores (PostgreSQL integer). */
export const MAX_WHOLE_NUMBER = 2147483647;

const KID = /^[A-Za-z0-9._-]{1,64}$/;
const KEY_BYTES = 32;

/**
 * Ed25519 public keys that everybody can read, so their private part is, or may be, known: the one of RFC 8037 (appendix A) and
 * those of the contract examples in src/test/fixtures/billing-contract. Compared by the bytes of the key.
 */
const PUBLISHED_KEYS = [
  "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
  "hBmZK3sQ-MJjnUhiZ7u9ElHV_xW2FXG5Vkc8PEBE_Yc",
  "97dMzCOmYcIu9shM44v7ntVPktu_LK0x9SwhnOA9NP4",
  "1iNq6qMvwuey75jWRMSdF90B1oOoAEYQbr2gckSzOG4",
].map((x) => Buffer.from(x, "base64url"));

type Env = Record<string, string | undefined>;

const read = (env: Env, name: string): string => env[name]?.trim() ?? "";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 32 bytes in their one base64url spelling, else null. */
function keyBytes(value: unknown): Buffer | null {
  if (typeof value !== "string") return null;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === KEY_BYTES && bytes.toString("base64url") === value ? bytes : null;
}

const isPublished = (key: Buffer): boolean => PUBLISHED_KEYS.some((published) => published.equals(key));

/**
 * The four settings together: `null` when none is set. An incomplete set or a wrong value throws; the message names the setting and
 * never its value. The deploy workflows run this same check before the migrations.
 */
export function parseBillingSettings(env: Env): BillingConnection | null {
  const settings = {
    BILLING_URL: read(env, "BILLING_URL"),
    BILLING_REQUEST_SIGNING_KEY: read(env, "BILLING_REQUEST_SIGNING_KEY"),
    BILLING_ENTITLEMENT_PUBLIC_KEYS: read(env, "BILLING_ENTITLEMENT_PUBLIC_KEYS"),
    BILLING_READ_ONLY_ENFORCED: read(env, "BILLING_READ_ONLY_ENFORCED"),
  };
  const missing = Object.entries(settings).flatMap(([name, value]) => (value === "" ? [name] : []));
  if (missing.length === Object.keys(settings).length) return null;
  if (missing.length > 0) throw new Error(`Set all four billing settings or none; missing: ${missing.join(", ")}`);

  const enforced = settings.BILLING_READ_ONLY_ENFORCED;
  if (enforced !== "true" && enforced !== "false") throw new Error("BILLING_READ_ONLY_ENFORCED must be true or false");
  const requestKey = parseRequestKey(settings.BILLING_REQUEST_SIGNING_KEY);
  const statementKeys = parseStatementKeys(settings.BILLING_ENTITLEMENT_PUBLIC_KEYS, requestKey.publicBytes);
  return {
    url: parseUrl(settings.BILLING_URL),
    requestKey: { kid: requestKey.kid, key: requestKey.key },
    statementKeys,
    enforceReadOnly: enforced === "true",
  };
}

/** The settings of this server. On a self-hosted one they are off, whatever is configured. */
export function readBillingSettings(
  env: Env = process.env,
  deployment: DeploymentMode = readDeploymentMode(),
  apiOrigin: () => string = getOAuthIssuerOrigin,
): BillingSettings | null {
  if (deployment === "self_hosted") return null;
  const connection = parseBillingSettings(env);
  return connection && { ...connection, apiOrigin: apiOrigin() };
}

function parseUrl(value: string): string {
  let origin = "";
  try {
    const url = new URL(value);
    if (url.protocol === "https:") origin = url.origin;
  } catch {
    // answered below, without the value
  }
  if (origin !== value) throw new Error("BILLING_URL must be https:// and the host in small letters, without a path or a slash at the end");
  return origin;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function parseRequestKey(value: string): { kid: string; key: KeyObject; publicBytes: Buffer } {
  const jwk = parseJson(value);
  const d = isRecord(jwk) ? keyBytes(jwk.d) : null;
  const x = isRecord(jwk) ? keyBytes(jwk.x) : null;
  if (!isRecord(jwk) || jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.kid !== "string" || !KID.test(jwk.kid) || !d || !x) {
    throw new Error("BILLING_REQUEST_SIGNING_KEY must be a private Ed25519 key as a JWK with a kid");
  }
  let key: KeyObject;
  let publicBytes: Buffer | null;
  try {
    key = createPrivateKey({ key: { kty: "OKP", crv: "Ed25519", d: d.toString("base64url"), x: x.toString("base64url") }, format: "jwk" });
    // from the private part: a wrong x would otherwise show only when the service refuses each request
    publicBytes = keyBytes(createPublicKey(key).export({ format: "jwk" }).x);
  } catch {
    throw new Error("BILLING_REQUEST_SIGNING_KEY is not a usable Ed25519 key");
  }
  if (!publicBytes?.equals(x)) throw new Error("BILLING_REQUEST_SIGNING_KEY has a public part that does not belong to its private part");
  if (isPublished(publicBytes)) throw new Error("BILLING_REQUEST_SIGNING_KEY is a published example key");
  return { kid: jwk.kid, key, publicBytes };
}

function parseStatementKeys(value: string, requestKey: Buffer): ReadonlyMap<string, StatementKey> {
  const wrong = (reason: string) => new Error(`BILLING_ENTITLEMENT_PUBLIC_KEYS ${reason}`);
  const list = parseJson(value);
  if (!Array.isArray(list) || list.length === 0) throw wrong("must be a JSON list of { kid, generation, x }");
  const keys = new Map<string, StatementKey>();
  const seen: Buffer[] = [];
  const generations = new Set<number>();
  for (const item of list as unknown[]) {
    // no other field: a private part (d) has no place on this server
    if (!isRecord(item) || Object.keys(item).sort().join() !== "generation,kid,x") throw wrong("needs exactly kid, generation and x for each key");
    const { kid, generation } = item;
    const x = keyBytes(item.x);
    if (typeof kid !== "string" || !KID.test(kid)) throw wrong("has a kid that is not valid");
    if (typeof generation !== "number" || !Number.isInteger(generation) || generation < 1 || generation > MAX_WHOLE_NUMBER) {
      throw wrong("needs a whole number of 1 or more as the generation");
    }
    if (!x) throw wrong("has an x that is not an Ed25519 public key");
    if (isPublished(x)) throw wrong("has a published example key");
    if (x.equals(requestKey)) throw wrong("has the key that signs the requests of this server");
    if (keys.has(kid) || generations.has(generation) || seen.some((other) => other.equals(x))) throw wrong("has the same kid, generation or key twice");
    seen.push(x);
    generations.add(generation);
    try {
      keys.set(kid, { generation, key: createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: x.toString("base64url") }, format: "jwk" }) });
    } catch {
      throw wrong("has an x that is not an Ed25519 public key");
    }
  }
  return keys;
}
