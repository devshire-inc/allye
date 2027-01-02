import { Inject, Injectable, Optional, ServiceUnavailableException } from "@nestjs/common";
import type { PlanType } from "@prisma/client";
import { DEPLOYMENT_MODE, type DeploymentMode } from "../../config/deployment.js";
import { PrismaService } from "../../database/prisma.service.js";
import { apiError } from "../http/api-error.js";
import { LoggerService } from "../logging/logger.service.js";
import { BYTES_PER_MB, OWN_SERVER_FEATURES, PLAN_FEATURES, PLAN_LIMIT_BUSY, type PlanFeatureName } from "./plan-limits.constants.js";
import { PLAN_LIMIT_DEFAULTS } from "./plan-limits.defaults.js";
import { PlanUsageRepository, type PlanDb, type PlanLimitRow } from "./plan-usage.repository.js";

export interface PlanLimitCheck {
  tenantId: string;
  feature: PlanFeatureName;
  /** Current usage. Bytes when `unit` is "mb", otherwise a plain count. */
  current: number;
  /** Amount about to be added (default 1; bytes when `unit` is "mb"). */
  increment?: number;
  /** "mb": current/increment are bytes, the limit is in MB (storage_mb). */
  unit?: "mb";
  /** The limit is the number of paid seats, not one of the plan. */
  seats?: boolean;
}

type NotOverCheck = Omit<PlanLimitCheck, "increment">;

/** A creation that must fit in the plan; the service counts what exists. */
export interface PlanRoomRequest {
  tenantId: string;
  feature: PlanFeatureName;
  /** How many are about to be added (default 1); bytes for `storage_mb`. */
  increment?: number;
  /** The person who gets the token; required for `max_pats`, which is per person. */
  userId?: string;
}

export interface PlanUsageLine {
  feature: PlanFeatureName;
  /** A count; whole MB, rounded up, for `storage_mb`. */
  used: number;
  /** The limit that applies now, already multiplied by the people; `null` = unlimited. */
  limit: number | null;
}

interface LimitText {
  one: string;
  many: string;
  next: string;
}

const LIMIT_TEXTS: Readonly<Record<Exclude<PlanFeatureName, "storage_mb">, LimitText>> = {
  max_teams: { one: "team", many: "teams", next: "Delete a team" },
  max_members: { one: "member", many: "members", next: "Remove a member" },
  max_projects: { one: "active project", many: "active projects", next: "Archive or delete a project" },
  max_pats: { one: "active personal access token", many: "active personal access tokens", next: "Revoke a token" },
  max_memories: { one: "memory", many: "memories", next: "Update or delete a memory" },
  max_skills: { one: "skill", many: "skills", next: "Move a skill to the trash" },
  max_kb_pages: { one: "knowledge base page", many: "knowledge base pages", next: "Move a page to the trash" },
};

/** The limit, the use and the next step, in English, as D-01 asks. */
function describe(feature: PlanFeatureName, limit: number, current: number, requested?: number): string {
  if (feature === PLAN_FEATURES.STORAGE_MB) {
    return `Your plan allows at most ${limit} MB of uploads. You already use ${current} MB. Delete files or upgrade your plan.`;
  }
  const text = LIMIT_TEXTS[feature];
  const asked = requested === undefined ? "" : ` You asked for ${requested} more and ${Math.max(0, limit - current)} fit.`;
  return `Your plan allows at most ${limit} ${limit === 1 ? text.one : text.many}. You already have ${current}.${asked} ${text.next} or upgrade your plan.`;
}

/** The same for an organization that pays for seats: there a seat can be added. */
function describeSeats(seats: number, people: number, requested?: number): string {
  const free = Math.max(0, seats - people);
  const asked = requested === undefined ? "" : ` You asked for ${requested} more and ${free} ${free === 1 ? "fits" : "fit"}.`;
  const used = people === 1 ? "1 active or invited person uses" : `${people} active or invited people use`;
  return `Your organization has ${seats} ${seats === 1 ? "seat" : "seats"}, and ${used} ${seats === 1 ? "it" : "them"}.${asked} Remove a member or add a seat.`;
}

/** SQLSTATE 55P03 (the wait for a lock was too long) or Prisma P2028 (the transaction ran out of time). */
function isBusy(error: unknown): boolean {
  const e = error as { code?: unknown; meta?: { code?: unknown } | null; message?: unknown } | null;
  if (!e || typeof e !== "object") return false;
  if (e.code === "P2028" || e.code === "55P03" || e.meta?.code === "55P03") return true;
  // a model call (not raw SQL) carries the SQLSTATE only in its text
  return typeof e.message === "string" && /\b55P03\b/.test(e.message);
}

/**
 * Runs a guarded write transaction for a caller without its own "busy" answer: a wait that was too long answers a 503
 * that may be retried, never a 500. Nothing was created.
 */
export async function answerPlanBusy<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!isBusy(error)) throw error;
    const busy = new ServiceUnavailableException({
      code: PLAN_LIMIT_BUSY,
      message: "Too many requests are changing the same thing right now. Nothing was created. Try again.",
    });
    throw Object.assign(busy, { headers: { "Retry-After": "2" } });
  }
}

@Injectable()
export class PlanLimitsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DEPLOYMENT_MODE) private readonly deployment: DeploymentMode = "cloud",
    @Optional() private readonly usage: PlanUsageRepository = new PlanUsageRepository(),
  ) {}

  /**
   * The exact check (ALY-342 BR-12). Call it inside the transaction that creates, after the caller's other locks and right
   * before the insert: it locks, then reads the limit and the count on that same transaction. The transaction must be READ
   * COMMITTED (the lock throws otherwise) and must do nothing outside the database after this
   * call (NFR-02). An unlimited feature takes no lock, except people in the cloud: paid seats and the plan are two reads, and only
   * under the lock, which a statement takes too, do they belong together.
   */
  async assertRoom(tx: PlanDb, request: PlanRoomRequest): Promise<void> {
    const { tenantId, feature, userId } = request;
    if (!this.sellsSeats(feature) && (await this.resolveLimit(tenantId, feature, tx)) === null) return;
    await this.usage.lock(tx, tenantId, feature, feature === PLAN_FEATURES.MAX_PATS ? userId : undefined);
    await this.assertRoomNow(tx, request);
  }

  /** The early check, without a lock, that avoids useless work before an upload or an invite. `assertRoom` decides. */
  async assertRoomEarly(request: PlanRoomRequest): Promise<void> {
    await this.assertRoomNow(this.prisma, request);
  }

  private async assertRoomNow(db: PlanDb, { tenantId, feature, increment, userId }: PlanRoomRequest): Promise<void> {
    const { limit, seats } = await this.findLimit(tenantId, feature, db);
    if (limit === null) return;
    const current = await this.usage.count(db, feature, tenantId, userId);
    const unit = feature === PLAN_FEATURES.STORAGE_MB ? "mb" : undefined;
    this.assertWithinResolvedLimit({ tenantId, feature, current, increment, unit, seats }, limit);
  }

  /** The plan the organization is on now. */
  async readPlan(tenantId: string): Promise<{ name: string; type: PlanType }> {
    const { plan } = await this.prisma.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { plan: { select: { name: true, type: true } } },
    });
    return plan;
  }

  /** All eight limits with what is used, in the order of PLAN_FEATURES: the numbers `assertRoom` refuses with. */
  async readUsage(tenantId: string, userId: string): Promise<PlanUsageLine[]> {
    const features = Object.values(PLAN_FEATURES);
    const rows = await this.usage.findLimits(this.prisma, tenantId);
    const seats = this.sellsSeats(PLAN_FEATURES.MAX_MEMBERS) ? await this.usage.findSeats(this.prisma, tenantId) : null;
    const people = await this.usage.countPeople(this.prisma, tenantId);
    // one after the other: one screen must not take ten connections of the pool
    const counts: number[] = [];
    for (const feature of features) counts.push(await this.usage.count(this.prisma, feature, tenantId, userId));
    return features.map((feature, i) => {
      const row = rows.find((r) => r.feature_name === feature) ?? null;
      const used = feature === PLAN_FEATURES.STORAGE_MB ? Math.ceil(counts[i] / BYTES_PER_MB) : counts[i];
      if (seats !== null && feature === PLAN_FEATURES.MAX_MEMBERS) return { feature, used, limit: seats };
      return { feature, used, limit: this.applies(feature) ? limitOf(feature, row, people) : null };
    });
  }

  /**
   * Limit of a feature for the tenant: for people the paid seats, if it pays; else the plan feature row (times the people when it is per person), else the built-in
   * default. `null` = unlimited (NULL limit_value, or an own server); a disabled feature is 0. DB errors propagate
   * (fail closed).
   */
  async resolveLimit(tenantId: string, feature: PlanFeatureName, db: PlanDb = this.prisma): Promise<number | null> {
    return (await this.findLimit(tenantId, feature, db)).limit;
  }

  private async findLimit(tenantId: string, feature: PlanFeatureName, db: PlanDb): Promise<{ limit: number | null; seats: boolean }> {
    if (!this.applies(feature)) return { limit: null, seats: false };
    // before the plan: the plan that people pay for has no limit of its own for people
    const seats = this.sellsSeats(feature) ? await this.usage.findSeats(db, tenantId) : null;
    if (seats !== null) return { limit: seats, seats: true };
    const row = await this.usage.findLimit(db, tenantId, feature);
    const people = row?.is_per_member ? await this.usage.countPeople(db, tenantId) : 1;
    return { limit: limitOf(feature, row, people), seats: false };
  }

  /** People are paid by the seat, and only in the cloud (ALY-380 BR-09). */
  private sellsSeats(feature: PlanFeatureName): boolean {
    return feature === PLAN_FEATURES.MAX_MEMBERS && this.deployment === "cloud";
  }

  /** On an own server only the limits for people and teams apply, whatever the plan (BR-11, D-14). */
  private applies(feature: PlanFeatureName): boolean {
    return this.deployment !== "self_hosted" || OWN_SERVER_FEATURES.has(feature);
  }

  /** Refuses a creation when `current + increment` would exceed the limit. */
  assertWithinResolvedLimit(check: PlanLimitCheck, limit: number | null): void {
    if (limit === null) return;
    const increment = check.increment ?? 1;
    const max = check.unit === "mb" ? limit * BYTES_PER_MB : limit;
    // written so that a number that is not one (NaN) is refused
    if (check.current + increment <= max) return;
    this.refuse(check, limit, check.unit !== "mb" && increment > 1 ? increment : undefined);
  }

  /** Refuses only when usage is already over the limit (resend invite, BR-06). */
  async assertNotOver({ tenantId, feature }: Pick<PlanRoomRequest, "tenantId" | "feature">): Promise<void> {
    const { limit, seats } = await this.findLimit(tenantId, feature, this.prisma);
    if (limit === null) return;
    const current = await this.usage.count(this.prisma, feature, tenantId);
    if (current > limit) this.refuse({ tenantId, feature, current, seats }, limit);
  }

  private refuse(check: NotOverCheck, limit: number, requested?: number): never {
    const current = check.unit === "mb" ? Math.ceil(check.current / BYTES_PER_MB) : check.current;
    const numbers = { feature: check.feature, limit, current, ...(requested === undefined ? {} : { requested }) };
    LoggerService.logInfo("plan_limit_reached", {
      service: "PlanLimitsService",
      tenant: { id: check.tenantId },
      data: numbers,
    });
    const message = check.seats ? describeSeats(limit, current, requested) : describe(check.feature, limit, current, requested);
    throw apiError("PLAN_LIMIT_REACHED", message, numbers);
  }
}

/** `row` is null when the plan has none for the feature. */
function limitOf(feature: PlanFeatureName, row: PlanLimitRow | null, people: number): number | null {
  if (!row) return PLAN_LIMIT_DEFAULTS[feature];
  if (!row.is_enabled) return 0;
  if (row.limit_value === null) return null;
  return row.is_per_member ? row.limit_value * people : row.limit_value;
}
