import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { isPositionExhausted, positionAfter } from "../../../../modules/kb/domain/kb-position.js";
import { KB_LIMIT_ENV, KbLimitsConfig } from "../../../../modules/kb/limits/kb-limits-config.js";
import { KbRateLimiter } from "../../../../modules/kb/limits/kb-rate-limiter.js";
import { describeDb } from "../projects/projects-db.harness.js";
import { hasTestDatabase } from "../../../closed-database.js";

/**
 * Harness of the kb real-database suites (ALY-42.16).
 *
 * Problem: the CI database is built by `prisma db push` (scripts/oauth-v2/database.cjs prepare), which
 * creates the kb_* tables and enums from schema.prisma but NOT what only the SQL migration holds:
 * CHECK constraints, partial unique indexes, the C collation of kb_pages.position, the generated
 * kb_chunks.tsv, triggers and their functions, the embedding state row, RLS and the revokes. The earlier
 * slices therefore skipped (with a warning naming ALY-42.16) every assertion that needs one of them.
 *
 * Decision: apply, once per run and idempotently, exactly those objects to the database the PrismaService
 * already points at, parsing them out of db/migrations/202610111900_kb_core itself (kb-core-apply.cjs):
 * every statement runs only when the object it creates is missing, in one transaction under a pg advisory
 * lock (parallel jest workers serialize; the second finds nothing to do), and verify.sql runs inside that
 * transaction (rolled back to a savepoint) before the commit. Rejected alternatives: running the migration
 * as is (its drift guard refuses a database that already has kb_* tables) and a separate disposable database
 * (the kb services read projects, teams, users and tenant_users, i.e. the whole chain would be needed).
 * Only the loopback `*_oauth_test` database is ever touched (same guard as the OAuth and Projects suites).
 *
 * What the CI workflow must provide: nothing new. DATABASE_URL = OAUTH_DATABASE_URL (loopback, *_oauth_test)
 * and a role that owns the tables (the `postgres` superuser of the service container; a few tests use
 * `session_replication_role = replica` and need it).
 *
 * Specs use `describeKbDb` (a beforeAll applies the objects before any spec code runs). `kbCoreMigrationApplied()`
 * is the synchronous answer needed at module load, where jest registers `it` / `it.skip`: it runs the same
 * apply in a child process and reports whether every object is present.
 */

interface ApplyResult {
  present: boolean;
  changed: number;
  steps: string[];
  error?: string;
}

interface KbCoreApplyModule {
  applyKbCore(connectionString?: string): Promise<ApplyResult>;
  verifyKbCore(connectionString?: string): Promise<string | null>;
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const kbCoreApply = require("./kb-core-apply.cjs") as KbCoreApplyModule;

const SCRIPT = path.join(__dirname, "kb-core-apply.cjs");

/** True when a database URL is configured for the suites (the same switch as `describeDb`). */
export function kbDatabaseConfigured(): boolean {
  return hasTestDatabase(process.env.OAUTH_DATABASE_URL);
}

/** Applies the missing kb_core objects (async, in process). Never throws; read `present` / `error`. */
export function applyKbCore(): Promise<ApplyResult> {
  if (!kbDatabaseConfigured()) return Promise.resolve({ present: false, changed: 0, steps: [], error: "no database configured" });
  return kbCoreApply.applyKbCore();
}

/** Runs verify.sql in a rolled back transaction; `null` when it passes. */
export function verifyKbCore(): Promise<string | null> {
  return kbCoreApply.verifyKbCore();
}

/** Applies the objects in a child process and waits (module load time). Result cached per module instance. */
let syncResult: ApplyResult | undefined;
export function applyKbCoreSync(): ApplyResult {
  if (syncResult) return syncResult;
  if (!kbDatabaseConfigured()) {
    syncResult = { present: false, changed: 0, steps: [], error: "no database configured" };
    return syncResult;
  }
  const run = spawnSync(process.execPath, [SCRIPT], { cwd: process.cwd(), env: process.env, encoding: "utf8", timeout: 180_000 });
  const lastLine = (run.stdout ?? "").trim().split("\n").pop() ?? "";
  try {
    syncResult = JSON.parse(lastLine) as ApplyResult;
  } catch {
    syncResult = { present: false, changed: 0, steps: [], error: `apply child failed: ${(run.stderr ?? "").slice(0, 300)}` };
  }
  return syncResult;
}

/**
 * Is the kb_core migration (CHECKs, partial indexes, triggers, ...) present on the database? Applies the
 * missing objects first (child process: jest registers `it` / `it.skip` before any async hook runs).
 * `false` without a database or when the apply failed (db-required.spec fails the CI run in that case).
 */
export function kbCoreMigrationApplied(): boolean {
  return applyKbCoreSync().present;
}

/**
 * `describeDb` plus a first `beforeAll` that applies the kb_core objects. Skipped locally without a
 * database; fails in CI without one (describeDb semantics). A failed apply fails the suite loudly.
 */
export const describeKbDb: jest.Describe = ((name: string, fn: () => void) =>
  describeDb(name, () => {
    beforeAll(async () => {
      const result = await applyKbCore();
      if (!result.present) throw new Error(`kb_core objects could not be applied: ${result.error ?? "unknown error"}`);
    }, 180_000);
    fn();
  })) as unknown as jest.Describe;

/**
 * Replaces the old "not applicable on a db push database" warnings: once the harness has applied the
 * objects a missing one is a failure in CI; it is only reported (not failed) where no database is
 * configured through the harness (a developer database built some other way).
 */
export function failIfKbObjectMissing(reason: string): void {
  if (process.env.CI) throw new Error(`${reason}: the kb_core objects must be present (harness kb-db.harness.ts did not apply them)`);
  console.warn(`${reason}: needs the kb_core migration objects (harness could not apply them)`);
}

/**
 * Limits with every per-minute rate at its configurable maximum (100,000) and the tenant factor at its
 * maximum (1,000): the realdb suites do hundreds of creates, moves and saves of one user in seconds, which
 * the production defaults (30 creates per minute, 300 per tenant) would answer with 429. Caps (depth,
 * children, pages, attachments, daily versions) keep their defaults: they are part of what is proven.
 */
export function relaxedLimitsConfig(): KbLimitsConfig {
  const MAX = 100_000;
  const values: Record<string, number> = {
    [KB_LIMIT_ENV.savesPerMinute]: MAX,
    [KB_LIMIT_ENV.createsPerMinute]: MAX,
    [KB_LIMIT_ENV.movesPerMinute]: MAX,
    [KB_LIMIT_ENV.restoresPerMinute]: MAX,
    [KB_LIMIT_ENV.deletesPerMinute]: MAX,
    [KB_LIMIT_ENV.mergesPerMinute]: MAX,
    [KB_LIMIT_ENV.sessionOpsPerMinute]: MAX,
    [KB_LIMIT_ENV.attachmentReadsPerMinute]: MAX,
    [KB_LIMIT_ENV.signBatchesPerMinute]: MAX,
    [KB_LIMIT_ENV.searchesPerMinute]: MAX,
    [KB_LIMIT_ENV.uploadsPerMinute]: MAX,
    [KB_LIMIT_ENV.tenantRateFactor]: 1_000,
  };
  return new KbLimitsConfig({ get: (name: string) => values[name] } as never);
}

/** A rate limiter over `relaxedLimitsConfig()` with its own in-memory store (one per service graph). */
export function relaxedRateLimiter(): KbRateLimiter {
  return new KbRateLimiter(undefined, relaxedLimitsConfig());
}

/**
 * A raw fixture `position` that the real position code accepts: `a0` (a 2 character integer part) plus the
 * decimal char codes of the label plus a final `z` (a fraction never ends in `0`). Injective in the label,
 * far from the service generated keys (`a0`, `a1`, ...), and validated with the real validator, so a bad
 * fixture fails here instead of as a 500 `kb.position_invalid` in a later service call.
 */
export function fixturePosition(label: string): string {
  const key = `a0${[...label].map((ch) => String(ch.charCodeAt(0)).padStart(3, "0")).join("")}z`;
  const probe = positionAfter(key);
  if (key.length > 64 || (isPositionExhausted(probe) && probe.reason === "invalid")) {
    throw new Error(`fixture position for "${label}" is not a valid kb position`);
  }
  return key;
}
