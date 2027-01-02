import { ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import type { OrganizationEntitlement } from "@prisma/client";
import { LoggerService } from "../../common/logging/logger.service.js";
import { PLAN_FEATURES } from "../../common/plan-limits/plan-limits.constants.js";
import { answerPlanBusy } from "../../common/plan-limits/plan-limits.service.js";
import { PlanUsageRepository } from "../../common/plan-limits/plan-usage.repository.js";
import { BILLING_SETTINGS, type BillingSettings } from "../../config/billing.js";
import { verifyEntitlementStatement, type EntitlementStatement } from "./entitlement-statement.js";
import { EntitlementRepository } from "./entitlement.repository.js";

export interface AppliedRevision {
  organization: string;
  /** The revision the API has now, whether this statement changed it or not. */
  revision: number;
}

/** After this time a request for fewer seats can no longer be accepted: 60 seconds of life and 60 of clock difference. */
export const REQUEST_IS_OVER_MS = 120_000;

/** The columns of a row that says something: a row can exist only because somebody asked for a payment page. */
type Stored = OrganizationEntitlement & { revision: number; generation: number; checked_at: Date };

/**
 * Applies checked statements of the billing service (ALY-380 D-142): the one way the plan of an existing organization changes. Nothing
 * here decides who pays; it only keeps the newest statement and what follows from it.
 */
@Injectable()
export class EntitlementService {
  constructor(
    private readonly repository: EntitlementRepository,
    private readonly usage: PlanUsageRepository,
    @Inject(BILLING_SETTINGS) private readonly settings: BillingSettings | null,
  ) {}

  /**
   * Checks the signed text and applies it in one transaction. Throws `InvalidStatementError` when it is not valid. `organization` is the
   * one that was asked for, when the statement came inside an answer of the service.
   */
  async apply(text: unknown, organization?: string): Promise<AppliedRevision> {
    if (this.settings === null) throw new NotFoundException();
    const now = new Date();
    const statement = verifyEntitlementStatement(text, this.settings, now, organization);
    const { outcome, revision } = await answerPlanBusy(() => this.store(statement, now));
    const data = { organization: statement.organization, revision: statement.revision, generation: statement.generation, plan: statement.plan };
    if (outcome === "applied") LoggerService.logInfo("entitlement.applied", { service: "EntitlementService", data });
    // the service forgot an organization that pays: somebody must look
    if (outcome === "unknown_there") LoggerService.logError("entitlement.rejected", { service: "EntitlementService", data: { ...data, reason: "unknown_organization" } });
    return { organization: statement.organization, revision };
  }

  private store(statement: EntitlementStatement, now: Date) {
    return this.repository.transaction(async (tx) => {
      const { organization } = statement;
      const locked = await this.repository.lockOrganization(tx, organization);
      if (!locked || locked.status === "cancelled") {
        throw new NotFoundException({ code: "ORGANIZATION_NOT_FOUND", message: "This organization does not exist or was deleted." });
      }
      await this.usage.lock(tx, organization, PLAN_FEATURES.MAX_MEMBERS);
      const row = await this.repository.lockEntitlement(tx, organization);
      const stored = isStored(row) ? row : null;
      const wasTeam = stored?.plan === "team";

      if (stored && statement.revision === 0 && wasTeam) return { outcome: "unknown_there" as const, revision: stored.revision };
      if (stored && !replaces(statement, stored)) return { outcome: "older" as const, revision: stored.revision };
      if (statement.plan === "team" && !wasTeam && locked.plan_type !== "free") {
        throw new ConflictException({ code: "ENTITLEMENT_NOT_MANAGED", message: "The plan of this organization was not set by a payment." });
      }

      await this.repository.saveStatement(tx, statement, now, endsPending(statement, stored, row));
      if (statement.plan === "team") await this.repository.setPlan(tx, organization, "Paid");
      else if (wasTeam) await this.repository.setPlan(tx, organization, "Free");
      return { outcome: "applied" as const, revision: statement.revision };
    });
  }
}

function isStored(row: OrganizationEntitlement | null): row is Stored {
  return row !== null && row.statement !== null && row.revision !== null && row.generation !== null && row.checked_at !== null;
}

/** A newer key always wins; then the higher revision; the same revision is written again unless it was read earlier. */
function replaces(statement: EntitlementStatement, stored: Stored): boolean {
  if (statement.generation !== stored.generation) return statement.generation > stored.generation;
  if (statement.revision !== stored.revision) return statement.revision > stored.revision;
  return statement.checkedAt >= stored.checked_at;
}

/**
 * Whether an applied statement decides a request for fewer seats, or for Free (stored as 1 seat), that has no answer yet: it was signed
 * after that request could no longer be accepted, or it is newer and says what was asked for. Until then the lower number stays.
 */
function endsPending(statement: EntitlementStatement, stored: Stored | null, row: OrganizationEntitlement | null): boolean {
  if (!row || row.pending_seats === null || row.pending_seats_at === null) return false;
  if (statement.issuedAt.getTime() - row.pending_seats_at.getTime() > REQUEST_IS_OVER_MS) return true;
  const newer = !stored || statement.generation > stored.generation || statement.revision > stored.revision;
  if (!newer) return false;
  if (statement.plan === "none") return row.pending_seats === 1;
  // the number that was already there says nothing about a request for Free
  return statement.seats === row.pending_seats && stored?.seats !== row.pending_seats;
}

