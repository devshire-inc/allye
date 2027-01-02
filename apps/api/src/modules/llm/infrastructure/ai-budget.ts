import { HttpException, HttpStatus } from "@nestjs/common";
import { LoggerService } from "../../../common/logging/logger.service.js";
import type { PrismaService } from "../../../database/prisma.service.js";
import type { AiBudgetConfig } from "../llm.config.js";

export const AI_BUDGET_REACHED = "AI_BUDGET_REACHED";
/** The shared rows: all free organizations together, and the part of those in their first days. */
export const FREE_SCOPE = "free";
export const FREE_NEW_SCOPE = "free_new";
/** Organizations younger than this get the smaller budget and share at most a quarter of the common one. */
const NEW_DAYS = 7;
const KEEP_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
/** An AI call never waits longer for its budget. */
const TIMEOUT_MS = 1000;
const ALERT_EVERY_MS = 60_000;
/** The common budget half used before this hour (UTC) is unusual. */
const EARLY_HOUR = 6;

/** No room today. `resetsAt` is the next 00:00 UTC. */
export class AiBudgetReachedError extends Error {
  constructor(readonly resetsAt: Date) {
    super("AI budget reached");
    this.name = "AiBudgetReachedError";
  }
}

/** The budget could not be reserved, and the organization is not known to pay. */
export class AiBudgetUnavailableError extends Error {
  constructor() {
    super("AI budget unavailable");
    this.name = "AiBudgetUnavailableError";
  }
}

/**
 * 429 for a request a person waits for. A distinct class, so the service layer and the save helpers pass exactly this one
 * through unmapped.
 */
export class TenantEmbeddingCapHttpException extends HttpException {
  /** Read by the global filter. */
  readonly headers?: Record<string, string>;

  constructor(reason: string | Date) {
    super(
      typeof reason === "string"
        ? reason
        : {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            code: AI_BUDGET_REACHED,
            message: `The AI budget for today is used up. It resets at ${reason.toISOString()}.`,
            details: { resetsAt: reason.toISOString() },
          },
      HttpStatus.TOO_MANY_REQUESTS,
    );
    if (typeof reason !== "string") this.headers = { "Retry-After": String(Math.max(1, Math.ceil((reason.getTime() - Date.now()) / 1000))) };
  }
}

/** UTF-8 bytes / 3, rounded up: also right for text that is not English. */
export function estimateTokens(texts: readonly string[]): number {
  return Math.ceil(texts.reduce((bytes, text) => bytes + Buffer.byteLength(text, "utf8"), 0) / 3);
}

export interface AiReservation {
  /** Replaces the estimate with the tokens the provider reported. Never throws. */
  settle(tokens: number): Promise<void>;
}

export type AiBudgetPort = Pick<AiBudget, "reserve">;

interface Row {
  day: Date;
  free: boolean;
  wanted: string[];
  ready: boolean;
  full: string[];
  /** Scope -> tokens after this call; empty when nothing was added. */
  added: Record<string, number>;
}

/**
 * The daily AI budget (ALY-377 D-51): one row for each day and scope in `ai_usage_daily`, shared by all instances. A free
 * organization counts in its own row and in the common one, a paying one only in its own; a call without an organization counts
 * as free. `reserve` runs before every attempt, and what a failed attempt reserved stays counted.
 */
export class AiBudget {
  /** What the last answer of the database said: true = free. Needed only when the database does not answer. */
  private readonly lastKnownFree = new Map<string, boolean>();
  private loggedDay = "";
  private readonly logged = new Set<string>();
  private lastUnavailableAt = -Infinity;

  constructor(
    private readonly prisma: Pick<PrismaService, "$queryRaw" | "$executeRaw">,
    private readonly config: AiBudgetConfig,
  ) {}

  async reserve(tenantId: string | undefined, tokens: number): Promise<AiReservation> {
    let row: Row;
    try {
      row = await withTimeout(this.add(tenantId || null, tokens));
    } catch {
      return this.withoutDatabase(tenantId);
    }
    const day = row.day.toISOString().slice(0, 10);
    if (tenantId) this.lastKnownFree.set(tenantId, row.free);
    for (const scope of row.full) this.logReached(day, scope, tenantId);
    const refused = Object.keys(row.added).length === 0;
    if (refused) throw new AiBudgetReachedError(new Date(row.day.getTime() + DAY_MS));
    this.watchFreePool(day, row.added[FREE_SCOPE], tokens);
    return { settle: (actual) => this.settle(row, actual - tokens) };
  }

  /** Counts in all rows of the call, or in none. The first call of a day makes the rows. */
  private async add(tenantId: string | null, tokens: number): Promise<Row> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const [row] = await this.tryAdd(tenantId, tokens);
      if (row.ready) return row;
      await this.prisma.$executeRaw`
        INSERT INTO public.ai_usage_daily (day, scope)
        SELECT ${row.day}::date, scope FROM unnest(${[...row.wanted].sort()}::text[]) AS scope
        ON CONFLICT DO NOTHING`;
      this.prisma.$executeRaw`DELETE FROM public.ai_usage_daily WHERE day < ${row.day}::date - ${KEEP_DAYS}::int`.catch(() => undefined);
    }
    throw new Error("the rows of the day are missing");
  }

  /** One statement: reads the plan, locks the rows always in the same order, and adds only when every row has room. */
  private tryAdd(tenantId: string | null, tokens: number): Promise<Row[]> {
    const { mode, limits } = this.config;
    return this.prisma.$queryRaw<Row[]>`
      WITH today AS (SELECT (now() AT TIME ZONE 'utc')::date AS day),
      org AS (
        SELECT t.id, p.type::text = 'free' AS is_free,
               t.created_at > (now() AT TIME ZONE 'utc') - ${NEW_DAYS}::int * interval '1 day' AS is_new,
               (SELECT count(*) FROM public.tenant_users u WHERE u.tenant_id = t.id AND u.status::text IN ('active', 'invited')) AS people
          FROM public.tenants t JOIN public.bko_plans p ON p.id = t.plan_id
         WHERE t.id = ${tenantId}::text
      ),
      wanted AS (
        SELECT id AS scope, CASE WHEN NOT is_free THEN ${limits?.perPerson ?? null}::bigint * greatest(people, 1)
                                 WHEN is_new THEN ${limits?.freeNew ?? null}::bigint
                                 ELSE ${limits?.free ?? null}::bigint END AS cap
          FROM org
        UNION ALL
        SELECT ${FREE_SCOPE}::text, ${limits?.freeTotal ?? null}::bigint WHERE coalesce((SELECT is_free FROM org), true)
        UNION ALL
        SELECT ${FREE_NEW_SCOPE}::text, ${limits?.freeTotal ?? null}::bigint / 4 FROM org WHERE is_free AND is_new
      ),
      held AS MATERIALIZED (
        SELECT d.scope, d.tokens, w.cap
          FROM public.ai_usage_daily d JOIN wanted w ON w.scope = d.scope
         WHERE d.day = (SELECT day FROM today)
         ORDER BY d.scope
           FOR UPDATE OF d
      ),
      verdict AS MATERIALIZED (
        SELECT count(*) = (SELECT count(*) FROM wanted) AS ready,
               coalesce(array_agg(scope) FILTER (WHERE tokens + ${tokens}::bigint > cap), '{}') AS full_scopes
          FROM held
      ),
      added AS (
        UPDATE public.ai_usage_daily d SET tokens = d.tokens + ${tokens}::bigint
          FROM held h, verdict v
         WHERE d.day = (SELECT day FROM today) AND d.scope = h.scope
           AND v.ready AND (${mode === "count"}::boolean OR v.full_scopes = '{}')
        RETURNING d.scope, d.tokens
      )
      SELECT (SELECT day FROM today) AS day, coalesce((SELECT is_free FROM org), true) AS free,
             (SELECT array_agg(scope) FROM wanted) AS wanted, v.ready, v.full_scopes AS "full",
             coalesce((SELECT jsonb_object_agg(scope, tokens) FROM added), '{}'::jsonb) AS added
        FROM verdict v`;
  }

  private async settle(row: Row, difference: number): Promise<void> {
    if (!Number.isFinite(difference) || Math.trunc(difference) === 0) return;
    const delta = Math.trunc(difference);
    try {
      const changed = await this.prisma.$queryRaw<Array<{ tokens: bigint }>>`
        WITH held AS MATERIALIZED (
          SELECT scope FROM public.ai_usage_daily
           WHERE day = ${row.day}::date AND scope = ANY(${row.wanted}::text[]) ORDER BY scope FOR UPDATE
        ),
        changed AS (
          UPDATE public.ai_usage_daily d SET tokens = greatest(0, d.tokens + ${delta}::bigint)
            FROM held h WHERE d.day = ${row.day}::date AND d.scope = h.scope
          RETURNING d.scope, d.tokens
        )
        SELECT tokens FROM changed WHERE scope = ${FREE_SCOPE}`;
      if (changed.length > 0) this.watchFreePool(row.day.toISOString().slice(0, 10), Number(changed[0].tokens), delta);
    } catch {
      this.logUnavailable();
    }
  }

  /** A paying organization goes on uncounted; a free or unknown one is refused, because nothing else would stop its cost. */
  private withoutDatabase(tenantId: string | undefined): AiReservation {
    this.logUnavailable();
    const pays = tenantId !== undefined && this.lastKnownFree.get(tenantId) === false;
    if (this.config.mode === "enforce" && !pays) throw new AiBudgetUnavailableError();
    return { settle: async () => undefined };
  }

  /** One alert each at half before 06:00, at 80% and at 100% of the common budget. */
  private watchFreePool(day: string, used: number | undefined, added: number): void {
    const total = this.config.limits?.freeTotal;
    if (used === undefined || total === undefined) return;
    for (const percent of [50, 80, 100]) {
      const mark = (total * percent) / 100;
      if (used < mark || used - added >= mark || (percent === 50 && new Date().getUTCHours() >= EARLY_HOUR)) continue;
      this.logFreePool(day, percent);
    }
  }

  private logFreePool(day: string, percent: number): void {
    if (this.firstToday(day, `pool:${percent}`)) log("ai_budget.free_pool", "error", { percent });
  }

  private logReached(day: string, scope: string, tenantId: string | undefined): void {
    if (this.firstToday(day, `reached:${scope}`)) {
      const shared = scope === FREE_SCOPE || scope === FREE_NEW_SCOPE;
      log("ai_budget.reached", "warn", { scope: shared ? scope : "organization", mode: this.config.mode, ...(!shared && { tenantId }) });
    }
    // The last call seldom fits exactly, so the first refusal also means that it is used up
    if (scope === FREE_SCOPE) this.logFreePool(day, 100);
  }

  /** In this instance; the marks of the common budget are passed only once for all of them. */
  private firstToday(day: string, key: string): boolean {
    if (day !== this.loggedDay) {
      this.loggedDay = day;
      this.logged.clear();
    }
    if (this.logged.has(key)) return false;
    this.logged.add(key);
    return true;
  }

  private logUnavailable(): void {
    if (Date.now() - this.lastUnavailableAt < ALERT_EVERY_MS) return;
    this.lastUnavailableAt = Date.now();
    log("ai_budget.unavailable", "error");
  }
}

async function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Ids and numbers only. */
function log(event: string, level: "warn" | "error", data: Record<string, unknown> = {}): void {
  const context = { service: "AiBudget", data: { event, ...data } };
  if (level === "error") LoggerService.logError(event, context);
  else LoggerService.logWarn(event, context);
}
