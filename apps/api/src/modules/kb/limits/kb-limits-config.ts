import { ConfigService } from "@nestjs/config";
import { Injectable, Optional } from "@nestjs/common";
import { LoggerService } from "../../../common/logging/logger.service.js";

/**
 * Effective, configurable caps of the knowledge base (ALY-42 D-19, BR-12, AC-34, AC-44).
 *
 * Every value is read through the global `ConfigService` (the pattern of `KB_TRASH_RETENTION_DAYS`) from
 * the environment variables below. The defaults are exactly the D-19 numbers. A value that is not an
 * integer inside its bounds is IGNORED and the default applies (a typo can never turn a safety cap off
 * or to zero); the names of ignored variables are logged once at startup (never their values). No env example
 * file is edited by the slice that introduced this file: the keys are documented here.
 *
 * The two attachment byte caps are optional (ALY-342 D-10): not set, or set to an ignored value, they are off and only
 * the files total of the plan applies.
 *
 * | variable                              | default       | bounds              | meaning |
 * |---------------------------------------|---------------|---------------------|---------|
 * | KB_LIMIT_CONTENT_CHARS                | 500000        | 1 .. 2000000        | Markdown characters of a page (the guard hard cap is 2,000,000) |
 * | KB_LIMIT_TITLE_CHARS                  | 200           | 1 .. 1000           | characters of a title |
 * | KB_LIMIT_DEPTH                        | 8             | 1 .. 64             | tree levels (64 is the database cycle trigger walk) |
 * | KB_LIMIT_CHILDREN_PER_PARENT          | 500           | 1 .. 100000         | live children of one page (Inbox included) |
 * | KB_LIMIT_PAGES_PER_SPACE              | 10000         | 1 .. 10000000       | live pages of a space |
 * | KB_LIMIT_ATTACHMENTS_PER_PAGE         | 50            | 1 .. 10000          | pending and ready attachments of a page |
 * | KB_LIMIT_TENANT_ATTACHMENT_BYTES      | off           | 1 .. 2^50           | stored attachment bytes of a tenant |
 * | KB_LIMIT_PERSONAL_ATTACHMENT_BYTES    | off           | 1 .. 2^50           | stored bytes of one member's personal space |
 * | KB_LIMIT_VERSIONS_PER_PAGE_PER_DAY    | 200           | 1 .. 100000         | version rows created per page per UTC day |
 * | KB_LIMIT_VERSION_BYTES_PER_USER_PER_DAY | 268435456    | 1 MiB .. 64 GiB     | stored bytes of version rows one user creates per UTC day (256 MiB) |
 * | KB_METRIC_VERSION_BYTES_WARN          | 5368709120    | 1 .. 2^50           | WARN log when a tenant adds more version bytes than this in a UTC day (5 GiB); never refuses |
 * | KB_LIMIT_UPLOADS_PER_MINUTE           | 30            | 1 .. 100000         | upload-url calls per user per minute |
 * | KB_LIMIT_AGENT_CREATES_PER_DAY        | 100           | 1 .. 100000         | page creates per agent actor per UTC day |
 * | KB_LIMIT_AGENT_MOVES_PER_DAY          | 200           | 1 .. 100000         | page moves per agent actor per UTC day |
 * | KB_LIMIT_AGENT_PAGES_PER_DAY          | 200           | 1 .. 100000         | DISTINCT pages written or restored per agent actor per UTC day |
 * | KB_RATE_SAVES_PER_MINUTE              | 120           | 4 .. 100000         | save weight per user per minute (merge 3, section write 2, links +1) |
 * | KB_RATE_CREATES_PER_MINUTE            | 30            | 1 .. 100000         | page creates per user per minute |
 * | KB_RATE_MOVES_PER_MINUTE              | 60            | 1 .. 100000         | page moves per user per minute |
 * | KB_RATE_RESTORES_PER_MINUTE           | 20            | 4 .. 100000         | restore weight per user per minute (version restore 2, trash restore 4) |
 * | KB_RATE_DELETES_PER_MINUTE            | 30            | 4 .. 100000         | delete weight per user per minute (a delete weighs 2, a purge 4) |
 * | KB_RATE_MERGES_PER_MINUTE             | 10            | 1 .. 100000         | stale-save merges per user per minute (merge CPU budget) |
 * | KB_RATE_SESSION_OPS_PER_MINUTE        | 240           | 1 .. 100000         | presence heartbeats plus session closes per user per minute |
 * | KB_RATE_ATTACHMENT_READS_PER_MINUTE   | 300           | 50 .. 100000        | signed download URLs per user per minute (a batch weighs its ids) |
 * | KB_RATE_SIGN_BATCHES_PER_MINUTE       | 60            | 1 .. 100000         | batched signing calls per user per minute |
 * | KB_RATE_SEARCHES_PER_MINUTE         | 60            | 1 .. 100000         | full-text searches per user per minute |
 * Rate lower bounds keep every weight satisfiable (a trash restore weighs 4, a delete 2 and a purge 4, a
 * merged save 3 + 1 for links, a signed batch up to 50 reads): a value below its bound is ignored like any
 * invalid one.
 * | KB_RATE_TENANT_FACTOR                 | 10            | 1 .. 1000           | per-tenant rate = per-user rate x factor, per bucket |
 */
export const KB_LIMIT_ENV = {
  contentChars: "KB_LIMIT_CONTENT_CHARS",
  titleChars: "KB_LIMIT_TITLE_CHARS",
  depth: "KB_LIMIT_DEPTH",
  childrenPerParent: "KB_LIMIT_CHILDREN_PER_PARENT",
  pagesPerSpace: "KB_LIMIT_PAGES_PER_SPACE",
  attachmentsPerPage: "KB_LIMIT_ATTACHMENTS_PER_PAGE",
  tenantAttachmentBytes: "KB_LIMIT_TENANT_ATTACHMENT_BYTES",
  personalAttachmentBytes: "KB_LIMIT_PERSONAL_ATTACHMENT_BYTES",
  versionsPerPagePerDay: "KB_LIMIT_VERSIONS_PER_PAGE_PER_DAY",
  versionBytesPerUserPerDay: "KB_LIMIT_VERSION_BYTES_PER_USER_PER_DAY",
  versionBytesWarn: "KB_METRIC_VERSION_BYTES_WARN",
  uploadsPerMinute: "KB_LIMIT_UPLOADS_PER_MINUTE",
  agentCreatesPerDay: "KB_LIMIT_AGENT_CREATES_PER_DAY",
  agentMovesPerDay: "KB_LIMIT_AGENT_MOVES_PER_DAY",
  agentPagesPerDay: "KB_LIMIT_AGENT_PAGES_PER_DAY",
  savesPerMinute: "KB_RATE_SAVES_PER_MINUTE",
  createsPerMinute: "KB_RATE_CREATES_PER_MINUTE",
  movesPerMinute: "KB_RATE_MOVES_PER_MINUTE",
  restoresPerMinute: "KB_RATE_RESTORES_PER_MINUTE",
  deletesPerMinute: "KB_RATE_DELETES_PER_MINUTE",
  mergesPerMinute: "KB_RATE_MERGES_PER_MINUTE",
  sessionOpsPerMinute: "KB_RATE_SESSION_OPS_PER_MINUTE",
  attachmentReadsPerMinute: "KB_RATE_ATTACHMENT_READS_PER_MINUTE",
  signBatchesPerMinute: "KB_RATE_SIGN_BATCHES_PER_MINUTE",
  searchesPerMinute: "KB_RATE_SEARCHES_PER_MINUTE",
  tenantRateFactor: "KB_RATE_TENANT_FACTOR",
} as const;

export type KbLimitKey = keyof typeof KB_LIMIT_ENV;
export type KbEffectiveLimits = { readonly [K in KbLimitKey]: number };

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/** An optional cap that is not set. */
const CAP_OFF = Number.POSITIVE_INFINITY;

/** D-19 defaults; the attachment byte caps are off (ALY-342 D-10). */
export const KB_DEFAULT_LIMITS: KbEffectiveLimits = Object.freeze({
  contentChars: 500_000,
  titleChars: 200,
  depth: 8,
  childrenPerParent: 500,
  pagesPerSpace: 10_000,
  attachmentsPerPage: 50,
  tenantAttachmentBytes: CAP_OFF,
  personalAttachmentBytes: CAP_OFF,
  versionsPerPagePerDay: 200,
  versionBytesPerUserPerDay: 256 * MIB,
  versionBytesWarn: 5 * GIB,
  uploadsPerMinute: 30,
  agentCreatesPerDay: 100,
  agentMovesPerDay: 200,
  agentPagesPerDay: 200,
  savesPerMinute: 120,
  createsPerMinute: 30,
  movesPerMinute: 60,
  restoresPerMinute: 20,
  deletesPerMinute: 30,
  mergesPerMinute: 10,
  sessionOpsPerMinute: 240,
  attachmentReadsPerMinute: 300,
  signBatchesPerMinute: 60,
  searchesPerMinute: 60,
  tenantRateFactor: 10,
});

const MAX_COUNT = 100_000;
const BOUNDS: Readonly<Record<KbLimitKey, readonly [number, number]>> = {
  contentChars: [1, 2_000_000],
  titleChars: [1, 1_000],
  depth: [1, 64],
  childrenPerParent: [1, MAX_COUNT],
  pagesPerSpace: [1, 10_000_000],
  attachmentsPerPage: [1, 10_000],
  tenantAttachmentBytes: [1, 2 ** 50],
  personalAttachmentBytes: [1, 2 ** 50],
  versionsPerPagePerDay: [1, MAX_COUNT],
  versionBytesPerUserPerDay: [MIB, 64 * GIB],
  versionBytesWarn: [1, 2 ** 50],
  uploadsPerMinute: [1, MAX_COUNT],
  agentCreatesPerDay: [1, MAX_COUNT],
  agentMovesPerDay: [1, MAX_COUNT],
  agentPagesPerDay: [1, MAX_COUNT],
  savesPerMinute: [4, MAX_COUNT],
  createsPerMinute: [1, MAX_COUNT],
  movesPerMinute: [1, MAX_COUNT],
  restoresPerMinute: [4, MAX_COUNT],
  deletesPerMinute: [4, MAX_COUNT],
  mergesPerMinute: [1, MAX_COUNT],
  sessionOpsPerMinute: [1, MAX_COUNT],
  attachmentReadsPerMinute: [50, MAX_COUNT],
  signBatchesPerMinute: [1, MAX_COUNT],
  searchesPerMinute: [1, MAX_COUNT],
  tenantRateFactor: [1, 1_000],
};

function parseInteger(raw: unknown, [min, max]: readonly [number, number]): number | null {
  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  if (!/^\d{1,16}$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

/**
 * Pure resolution of the effective limits from a reader of environment values. `ignored` lists the
 * environment variable NAMES whose value was present but unusable (never the values).
 */
export function resolveKbLimits(read: (name: string) => unknown): { limits: KbEffectiveLimits; ignored: string[] } {
  const out: Record<string, number> = {};
  const ignored: string[] = [];
  for (const key of Object.keys(KB_LIMIT_ENV) as KbLimitKey[]) {
    const name = KB_LIMIT_ENV[key];
    const raw = read(name);
    if (raw === undefined || raw === null || raw === "") {
      out[key] = KB_DEFAULT_LIMITS[key];
      continue;
    }
    const parsed = parseInteger(raw, BOUNDS[key]);
    if (parsed === null) {
      ignored.push(name);
      out[key] = KB_DEFAULT_LIMITS[key];
    } else {
      out[key] = parsed;
    }
  }
  return { limits: Object.freeze(out) as KbEffectiveLimits, ignored };
}

/**
 * Injectable holder of the effective limits, read ONCE at construction (a deploy changes them). Without
 * a `ConfigService` (unit tests that build services by hand) the D-19 defaults apply.
 */
@Injectable()
export class KbLimitsConfig {
  readonly values: KbEffectiveLimits;
  readonly ignored: readonly string[];

  constructor(@Optional() config?: ConfigService) {
    const resolved = config
      ? resolveKbLimits((name) => config.get<unknown>(name))
      : { limits: KB_DEFAULT_LIMITS, ignored: [] as string[] };
    this.values = resolved.limits;
    this.ignored = resolved.ignored;
    if (this.ignored.length > 0) {
      try {
        LoggerService.logWarn("kb limit configuration ignored", {
          service: "KbLimitsConfig",
          method: "constructor",
          data: { code: "KB_LIMIT_CONFIG_IGNORED", variables: [...this.ignored] },
        });
      } catch {
        /* logging never changes the outcome */
      }
    }
  }
}
