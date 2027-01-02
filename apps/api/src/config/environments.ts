import { config } from "dotenv";
import { resolveJsonBodyLimit } from "./body-parser.js";
import { parseTrustProxyHops } from "./trust-proxy.js";
import { parseEdgeProxySecrets } from "./edge-proxy.js";
import { parseDcrLimits } from "../modules/oauth/oauth-dcr-limits.middleware.js";

// Load environment variables
config({ quiet: true });

export interface EnvironmentConfig {
  // Server
  NODE_ENV: string;
  PORT: number;
  HOST: string;

  // Database
  DATABASE_URL: string;

  // Supabase
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;

  // Logging
  LOG_LEVEL: string;
  LOG_FORMAT: "json" | "simple";
  SLOW_OPERATION_THRESHOLD_MS: number;
  SKIP_SUCCESS_LOGS: boolean;

  // Rate Limiting
  RATE_LIMIT_WINDOW: number;
  RATE_LIMIT_MAX: number;

  // CORS
  CORS_ORIGIN: string[];

  // Health Check
  HEALTH_CHECK_INTERVAL: number;
  HEALTH_CHECK_TIMEOUT: number;

  // Frontend
  FRONTEND_URL: string;

  // Transactional mail (ALY-225 D-02); empty means mail is unavailable (MailService fails closed)
  RESEND_API_KEY: string;
  MAIL_FROM: string;
  MAIL_REPLY_TO: string;

  // HTTP
  JSON_BODY_LIMIT: string;
  TRUST_PROXY_HOPS: number;
  // Edge secrets (ALY-200 D-03): zero (override disabled), one, or two during a rotation; never logged.
  EDGE_PROXY_SECRET: readonly string[];

  // OAuth dynamic client registration limits (ALY-98 D-04); 0 per-hour disables the limit
  OAUTH_DCR_MAX_PER_HOUR_PER_IP: number;
  OAUTH_DCR_MAX_BODY_BYTES: number;

  GEMINI_EMBEDDING_RPM: number;
  GEMINI_EMBEDDING_RPD: number;
  GEMINI_FLASH_RPM: number;
  GEMINI_FLASH_RPD: number;
  GEMINI_COOLDOWN_MS: number;
  GEMINI_RATE_LIMITER_ENABLED: boolean;
}

/** Without CORS_ORIGIN a development server allows the local web app; a deployed one allows no other origin. */
export function defaultCorsOrigins(nodeEnv: string | undefined): string[] {
  if (nodeEnv === "production" || nodeEnv === "staging") return [];
  return ["localhost", "127.0.0.1"].flatMap((host) => [3000, 3001, 5173].map((port) => `http://${host}:${port}`));
}

// Environment validation
function validateEnvironment(): EnvironmentConfig {
  const requiredVars = [
    "DATABASE_URL",
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    // API token signing key and kid (ALY-192 D-08). Only their presence is checked here, and the
    // PEM never goes on `env`: JwtService.onModuleInit validates both and owns the key.
    "API_JWT_PRIVATE_KEY",
    "API_JWT_KID",
  ];

  const missing = requiredVars.filter((varName) => !process.env[varName]);

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(", ")}`,
    );
  }

  return {
    // Server
    NODE_ENV: process.env.NODE_ENV || "development",
    PORT: parseInt(process.env.PORT || "3000", 10),
    HOST: process.env.HOST || "0.0.0.0",

    // Database
    DATABASE_URL: process.env.DATABASE_URL!,

    // Supabase
    SUPABASE_URL: process.env.SUPABASE_URL!,
    SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY!,

    // Logging
    LOG_LEVEL: process.env.LOG_LEVEL || "info",
    LOG_FORMAT: (process.env.LOG_FORMAT as "json" | "simple") || "json",
    SLOW_OPERATION_THRESHOLD_MS: parseInt(
      process.env.SLOW_OPERATION_THRESHOLD_MS || "4000",
      10,
    ),
    SKIP_SUCCESS_LOGS: process.env.SKIP_SUCCESS_LOGS !== "false",

    // Rate Limiting (per user when authenticated, per IP when not)
    RATE_LIMIT_WINDOW: parseInt(process.env.RATE_LIMIT_WINDOW || "60000", 10), // 1 minute
    RATE_LIMIT_MAX: parseInt(process.env.RATE_LIMIT_MAX || "300", 10), // 300 req/min per user

    // CORS
    CORS_ORIGIN: process.env.CORS_ORIGIN
      ? process.env.CORS_ORIGIN.split(",")
      : defaultCorsOrigins(process.env.NODE_ENV),

    // Health Check
    HEALTH_CHECK_INTERVAL: parseInt(
      process.env.HEALTH_CHECK_INTERVAL || "30000",
      10,
    ), // 30 seconds
    HEALTH_CHECK_TIMEOUT: parseInt(
      process.env.HEALTH_CHECK_TIMEOUT || "5000",
      10,
    ), // 5 seconds

    // Frontend
    FRONTEND_URL: process.env.FRONTEND_URL || "http://localhost:3000",

    // Transactional mail (ALY-225 D-02): never required at boot, a missing value fails closed per send.
    RESEND_API_KEY: process.env.RESEND_API_KEY || "",
    MAIL_FROM: process.env.MAIL_FROM || "",
    MAIL_REPLY_TO: process.env.MAIL_REPLY_TO || "",

    // JSON body limit (specs have no content size limit; API-F2-13)
    JSON_BODY_LIMIT: resolveJsonBodyLimit(process.env.JSON_BODY_LIMIT),

    // Proxy hops in front of the API (ALY-192 D-11); an invalid value stops startup here, at import.
    TRUST_PROXY_HOPS: parseTrustProxyHops(process.env.TRUST_PROXY_HOPS),

    // Edge secret(s) for the Cloudflare client IP (ALY-200 AC-04); an invalid value stops startup here, at import.
    EDGE_PROXY_SECRET: parseEdgeProxySecrets(process.env.EDGE_PROXY_SECRET),

    // DCR limits (ALY-98 D-04): an invalid value stops startup here, at import.
    OAUTH_DCR_MAX_PER_HOUR_PER_IP: parseDcrLimits(process.env).maxPerHourPerIp,
    OAUTH_DCR_MAX_BODY_BYTES: parseDcrLimits(process.env).maxBodyBytes,

    GEMINI_EMBEDDING_RPM: parseInt(process.env.GEMINI_EMBEDDING_RPM || "12", 10),
    GEMINI_EMBEDDING_RPD: parseInt(
      process.env.GEMINI_EMBEDDING_RPD || "1400",
      10,
    ),
    GEMINI_FLASH_RPM: parseInt(process.env.GEMINI_FLASH_RPM || "12", 10),
    GEMINI_FLASH_RPD: parseInt(process.env.GEMINI_FLASH_RPD || "1400", 10),
    GEMINI_COOLDOWN_MS: parseInt(process.env.GEMINI_COOLDOWN_MS || "60000", 10),
    GEMINI_RATE_LIMITER_ENABLED:
      process.env.GEMINI_RATE_LIMITER_ENABLED !== "false",
  };
}

// Export validated config
export const env = validateEnvironment();

/** Address of the web app in links and mails: FRONTEND_URL, else the hosted app in production and localhost elsewhere. */
export function getFrontendUrl(): string {
  if (process.env.FRONTEND_URL) return process.env.FRONTEND_URL;
  return env.NODE_ENV === "production" ? "https://allye.app" : "http://localhost:3000";
}

export type MemoryRetentionMode = "report" | "archive";

/**
 * Memory retention mode (ALY-36 D-07/D-23). Read at every call from MEMORY_RETENTION_MODE.
 * Only the exact value `archive` enables archiving (no trim, no case folding); unset or any other value is `report`
 * (fail safe: the job never archives by accident).
 */
export function getMemoryRetentionMode(): MemoryRetentionMode {
  return process.env.MEMORY_RETENTION_MODE === "archive" ? "archive" : "report";
}

let invalidTeamHeaderModeWarned = false;

/** Test seam: re-arms the once-per-process invalid-value warning. */
export function resetTeamHeaderModeWarning(): void {
  invalidTeamHeaderModeWarned = false;
}

let invalidPatRequireScopesWarned = false;

/** Test seam: re-arms the once-per-process invalid-value warning. */
export function resetPatRequireScopesWarning(): void {
  invalidPatRequireScopesWarned = false;
}

/**
 * Whether PAT creation must carry a valid scope list (ALY-213 D-05). Read at every call from
 * PAT_REQUIRE_SCOPES. Only `false` (trimmed, case-insensitive) switches it off; unset or empty is true, and any
 * other value than `true` is true with one warning.
 */
export function getPatRequireScopes(): boolean {
  const raw = (process.env.PAT_REQUIRE_SCOPES ?? "").trim().toLowerCase();
  if (raw === "false") return false;
  if (raw !== "" && raw !== "true" && !invalidPatRequireScopesWarned) {
    invalidPatRequireScopesWarned = true;
    // eslint-disable-next-line no-console
    console.warn("PAT_REQUIRE_SCOPES has an invalid value; failing closed to true. Allowed values: true, false.");
  }
  return true;
}

let invalidPatScopeModeWarned = false;

/** Test seam: re-arms the once-per-process invalid-value warning. */
export function resetPatScopeModeWarning(): void {
  invalidPatScopeModeWarned = false;
}

export type PatScopeMode = "log" | "enforce";

/**
 * Whether PAT scopes are only logged or enforced on AuthGuard routes (ALY-213 D-05). Read at every call from
 * PAT_SCOPE_MODE. Only `log` (trimmed, case-insensitive) switches the enforcement off; unset or empty is `enforce`,
 * and so is any other value, with one warning.
 */
export function getPatScopeMode(): PatScopeMode {
  const raw = (process.env.PAT_SCOPE_MODE ?? "").trim().toLowerCase();
  if (raw === "log") return "log";
  if (raw !== "" && raw !== "enforce" && !invalidPatScopeModeWarned) {
    invalidPatScopeModeWarned = true;
    // eslint-disable-next-line no-console
    console.warn("PAT_SCOPE_MODE has an invalid value; failing closed to enforce. Allowed values: log, enforce.");
  }
  return "enforce";
}

let invalidPatLegacyUntilWarned = false;

/** Test seam: re-arms the once-per-process invalid-value warning. */
export function resetPatLegacyFullAccessUntilWarning(): void {
  invalidPatLegacyUntilWarned = false;
}

/**
 * Sunset of legacy full-access PATs (ALY-213 D-03). Read at every call from PAT_LEGACY_FULL_ACCESS_UNTIL
 * (ISO 8601). Unset, blank or unparseable → null (legacy PATs are denied once enforcement is on); an
 * unparseable value logs one warning. There is no default: the value is set by hand per environment.
 */
export function getPatLegacyFullAccessUntil(): Date | null {
  const raw = (process.env.PAT_LEGACY_FULL_ACCESS_UNTIL ?? "").trim();
  if (raw === "") return null;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    if (!invalidPatLegacyUntilWarned) {
      invalidPatLegacyUntilWarned = true;
      // eslint-disable-next-line no-console
      console.warn("PAT_LEGACY_FULL_ACCESS_UNTIL is not a valid date; legacy PATs will be denied. Use ISO 8601.");
    }
    return null;
  }
  return date;
}

export type TeamHeaderMode = "warn" | "enforce";

/**
 * Handling of an explicit X-Team-Id / ?teamId that is not one of the caller's teams on memory routes
 * (ALY-36 D-06). Read at every call from TEAM_HEADER_MODE. Only `warn` (trimmed, case-insensitive) switches the
 * enforcement off; unset or empty is `enforce`, and so is any other value, with one warning.
 */
export function getTeamHeaderMode(): TeamHeaderMode {
  const raw = (process.env.TEAM_HEADER_MODE ?? "").trim().toLowerCase();
  if (raw === "warn") return "warn";
  if (raw !== "" && raw !== "enforce" && !invalidTeamHeaderModeWarned) {
    invalidTeamHeaderModeWarned = true;
    // eslint-disable-next-line no-console
    console.warn(
      "TEAM_HEADER_MODE has an invalid value; failing closed to enforce. Allowed values: warn, enforce.",
    );
  }
  return "enforce";
}

let invalidTeamHeaderScopeWarned = false;

/** Test seam: re-arms the once-per-process invalid-value warning. */
export function resetTeamHeaderScopeWarning(): void {
  invalidTeamHeaderScopeWarned = false;
}

export type TeamHeaderScope = "memories" | "all";

/**
 * Which routes reject a foreign X-Team-Id (ALY-222 D-02). Read at every call from TEAM_HEADER_SCOPE. Only
 * `memories` (trimmed, case-insensitive) narrows it to the memory routes; unset or empty is `all`, and so is any
 * other value, with one warning (the value is never echoed).
 */
export function getTeamHeaderScope(): TeamHeaderScope {
  const raw = (process.env.TEAM_HEADER_SCOPE ?? "").trim().toLowerCase();
  if (raw === "memories") return "memories";
  if (raw !== "" && raw !== "all" && !invalidTeamHeaderScopeWarned) {
    invalidTeamHeaderScopeWarned = true;
    // eslint-disable-next-line no-console
    console.warn("TEAM_HEADER_SCOPE has an invalid value; using all. Allowed values: memories, all.");
  }
  return "all";
}

let invalidMemoryScopeEnforcementWarned = false;

/** Test seam: re-arms the once-per-process invalid-value warning. */
export function resetMemoryScopeEnforcementWarning(): void {
  invalidMemoryScopeEnforcementWarned = false;
}

export type MemoryScopeEnforcement = "off" | "log" | "on";

/**
 * Enforcement of the memory route-to-scope table (ALY-36 AC-22, D-22). Read at every call from
 * MEMORY_SCOPE_ENFORCEMENT. Only `off` and `log` (trimmed, case-insensitive) weaken it; unset or empty is `on`,
 * and so is any other value, with one warning (the value is never echoed).
 */
export function getMemoryScopeEnforcement(): MemoryScopeEnforcement {
  const raw = (process.env.MEMORY_SCOPE_ENFORCEMENT ?? "").trim().toLowerCase();
  if (raw === "off" || raw === "log") return raw;
  if (raw === "" || raw === "on") return "on";
  if (!invalidMemoryScopeEnforcementWarned) {
    invalidMemoryScopeEnforcementWarned = true;
    // eslint-disable-next-line no-console
    console.warn(
      "MEMORY_SCOPE_ENFORCEMENT has an invalid value; failing closed to on. Allowed values: off, log, on.",
    );
  }
  return "on";
}
