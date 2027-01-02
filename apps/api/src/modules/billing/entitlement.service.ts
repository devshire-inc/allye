import { ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import type { OrganizationEntitlement, Prisma } from "@prisma/client";
import { LoggerService } from "../../common/logging/logger.service.js";
import { PLAN_FEATURES } from "../../common/plan-limits/plan-limits.constants.js";
import { MailService, type MailType } from "../../common/mail/mail.service.js";
import { renderBillingGraceMail } from "../../common/mail/templates/billing-grace.template.js";
import { answerPlanBusy } from "../../common/plan-limits/plan-limits.service.js";
import { PlanUsageRepository } from "../../common/plan-limits/plan-usage.repository.js";
import { BILLING_SETTINGS, type BillingSettings } from "../../config/billing.js";
import { gracePhase } from "../../access/permissions/read-only-check.js";
import { BillingRefusal } from "./billing-client.js";
import { verifyEntitlementStatement, type EntitlementStatement } from "./entitlement-statement.js";
import { EntitlementRepository, type EntitlementState } from "./entitlement.repository.js";

export interface AppliedRevision {
  organization: string;
  /** The revision the API has now, whether this statement changed it or not. */
  revision: number;
}

/** After this time a request for fewer seats can no longer be accepted: 60 seconds of life and 60 of clock difference. */
export const REQUEST_IS_OVER_MS = 120_000;

/** What the log of a failed mail calls this one. */
const GRACE_MAIL: MailType = "billing_grace";

/** An asked payment page may still be paid in this time. */
const CHECKOUT_COUNTS_MS = 24 * 60 * 60 * 1000;

/** Above this many organizations the memory of today's alerts starts again. */
const MAX_ALERTED = 10_000;

/** The organization as its stored statement and its people are now. */
export interface BillingOverview {
  /** `null` when no statement says that the organization pays. */
  subscription: EntitlementState | null;
  checkoutAskedAt: Date | null;
  people: number;
}

/** The columns of a row that says something: a row can exist only because somebody asked for a payment page. */
type Stored = OrganizationEntitlement & { revision: number; generation: number; checked_at: Date };

/**
 * Applies checked statements of the billing service (ALY-380 D-142): the one way the plan of an existing organization changes. Nothing
 * here decides who pays; it only keeps the newest statement and what follows from it. It also keeps the lower number of people while a
 * request for fewer seats, or for Free, has no answer (BR-03), and is the only one that uses the table of entitlements.
 */
@Injectable()
export class EntitlementService {
  /** Organizations that were alerted as unknown on `day`. */
  private alerted = { day: "", organizations: new Set<string>() };

  constructor(
    private readonly repository: EntitlementRepository,
    private readonly usage: PlanUsageRepository,
    @Inject(BILLING_SETTINGS) private readonly settings: BillingSettings | null,
    private readonly mail: MailService,
  ) {}

  /**
   * Checks the signed text and applies it in one transaction. Throws `InvalidStatementError` when it is not valid. `organization` is the
   * one that was asked for, when the statement came inside an answer of the service; `requestedAt` is the stored time of the request
   * for fewer seats, or for Free, that it answers.
   */
  async apply(text: unknown, organization?: string, requestedAt?: Date | null): Promise<AppliedRevision> {
    if (this.settings === null) throw new NotFoundException();
    const now = new Date();
    const statement = verifyEntitlementStatement(text, this.settings, now, organization);
    const { outcome, revision, graceStarted } = await answerPlanBusy(() => this.store(statement, now, requestedAt ?? null));
    const data = { organization: statement.organization, revision: statement.revision, generation: statement.generation, plan: statement.plan };
    if (outcome === "applied") LoggerService.logInfo("entitlement.applied", { service: "EntitlementService", data });
    // after the commit, and not awaited: whoever sent the statement does not wait for a mail
    if (graceStarted) void this.sendGraceNotice(statement);
    // the service forgot an organization that pays: somebody must look
    if (outcome === "unknown_there" && this.isFirstToday(statement.organization, now)) LoggerService.logError("entitlement.rejected", { service: "EntitlementService", data: { ...data, reason: "unknown_organization" } });
    return { organization: statement.organization, revision };
  }

  async overview(organization: string): Promise<BillingOverview> {
    const state = await this.repository.findState(organization);
    const people = await this.usage.countPeople(this.repository.db, organization);
    return { subscription: state?.plan === "team" ? state : null, checkoutAskedAt: state?.checkout_asked_at ?? null, people };
  }

  /** Before a payment page is asked for: refuses what cannot be bought, and writes that it was asked for. */
  prepareCheckout(organization: string, seats: number): Promise<{ name: string; people: number }> {
    return answerPlanBusy(() =>
      this.repository.transaction(async (tx) => {
        const { locked, row } = await this.lockAll(tx, organization);
        if (locked.plan_type !== "free" && row?.plan !== "team") throw new BillingRefusal("BILLING_NOT_OFFERED");
        const people = await this.usage.countPeople(tx, organization);
        if (seats < people) throw new BillingRefusal("BILLING_SEATS_BELOW_PEOPLE", { people });
        await this.repository.saveCheckoutAsked(tx, organization, new Date());
        return { name: await this.repository.findName(tx, organization), people };
      }),
    );
  }

  /**
   * Before a change, or back to Free, is asked for. Fewer seats count from here on (BR-03); `requestedAt` is then the time that is
   * stored with them, which is also the time the request must carry, else `null`.
   */
  prepareChange(organization: string, ask: { seats?: number } | "free"): Promise<{ people: number; requestedAt: Date | null }> {
    return answerPlanBusy(() =>
      this.repository.transaction(async (tx) => {
        const { row } = await this.lockAll(tx, organization);
        if (row && row.pending_seats !== null) throw new BillingRefusal("BILLING_CHANGE_LOCKED");
        const people = await this.usage.countPeople(tx, organization);
        const pays = row?.plan === "team";
        if (ask === "free" && !(pays && row.live === false && people <= 1)) throw new BillingRefusal("BILLING_FREE_NOT_ALLOWED");
        const seats = ask === "free" ? 1 : ask.seats;
        if (seats !== undefined && seats < people) throw new BillingRefusal("BILLING_SEATS_BELOW_PEOPLE", { people });
        const isFewer = pays && seats !== undefined && row.seats !== null && seats < row.seats;
        if (ask !== "free" && !isFewer) return { people, requestedAt: null };
        const requestedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
        await this.repository.savePending(tx, organization, seats as number, requestedAt);
        return { people, requestedAt };
      }),
    );
  }

  /** The service refused the request of `requestedAt`: the number of the statement counts again at once. */
  endRequest(organization: string, requestedAt: Date): Promise<void> {
    return this.repository.endPending(organization, requestedAt);
  }

  /**
   * Whether the newest statement must be asked for before the organization is deleted: it has one, or somebody may be paying right now.
   * Without billing on this server nothing is asked.
   */
  async mayHaveSubscription(organization: string): Promise<boolean> {
    if (this.settings === null) return false;
    const state = await this.repository.findState(organization);
    if (!state) return false;
    return state.plan !== null || (state.checkout_asked_at !== null && Date.now() - state.checkout_asked_at.getTime() <= CHECKOUT_COUNTS_MS);
  }

  /** Whether one of them has a subscription that will renew, as stored. The caller holds the lock of the organizations. Without billing: no. */
  async hasRenewing(tx: Prisma.TransactionClient, organizations: string[]): Promise<boolean> {
    return this.settings !== null && organizations.length > 0 && (await this.repository.countRenewing(tx, organizations)) > 0;
  }

  /** Every organization on a paid plan, and who set that plan (BR-07). */
  async listPaid(): Promise<Array<{ id: string; source: "statement" | "operator" }>> {
    return (await this.repository.findPaid()).map(({ id, pays }) => ({ id, source: pays ? "statement" : "operator" }));
  }

  /** Organizations with a request that can no longer be accepted and has no answer yet. */
  listUndecided(now: Date, limit: number): Promise<string[]> {
    return this.repository.findUndecided(new Date(now.getTime() - REQUEST_IS_OVER_MS), limit);
  }

  /** Organizations whose grace goes on only because their state is too old to end it (D-144). */
  async listStale(now: Date): Promise<string[]> {
    return (await this.repository.findPastGrace(now)).filter((row) => gracePhase(row, now) === "stale").map((row) => row.tenant_id);
  }

  /** The three locks in their one order: organization, plan limit of people, entitlement. */
  private async lockAll(tx: Prisma.TransactionClient, organization: string) {
    const locked = await this.repository.lockOrganization(tx, organization);
    if (!locked || locked.status === "cancelled") {
      throw new NotFoundException({ code: "ORGANIZATION_NOT_FOUND", message: "This organization does not exist or was deleted." });
    }
    await this.usage.lock(tx, organization, PLAN_FEATURES.MAX_MEMBERS);
    return { locked, row: await this.repository.lockEntitlement(tx, organization) };
  }

  /** One mail to the owner (AC-15). A failure is logged and changes nothing else. */
  private async sendGraceNotice({ organization, reason, readOnlyAt }: EntitlementStatement): Promise<void> {
    try {
      const owner = await this.repository.findOwner(organization);
      if (!owner || readOnlyAt === null) return;
      await this.mail.send({ to: owner.email, type: GRACE_MAIL, ...renderBillingGraceMail({ tenantName: owner.name, reason, readOnlyAt }) });
    } catch {
      LoggerService.logError("billing.grace_notice_failed", { service: "EntitlementService", data: { organization } });
    }
  }

  private isFirstToday(organization: string, now: Date): boolean {
    const day = now.toISOString().slice(0, 10);
    if (this.alerted.day !== day || this.alerted.organizations.size >= MAX_ALERTED) this.alerted = { day, organizations: new Set() };
    if (this.alerted.organizations.has(organization)) return false;
    this.alerted.organizations.add(organization);
    return true;
  }

  private store(statement: EntitlementStatement, now: Date, requestedAt: Date | null) {
    return this.repository.transaction(async (tx) => {
      const { organization } = statement;
      const { locked, row } = await this.lockAll(tx, organization);
      const stored = isStored(row) ? row : null;
      const wasTeam = stored?.plan === "team";

      if (stored && statement.revision === 0 && wasTeam) return { outcome: "unknown_there" as const, revision: stored.revision, graceStarted: false };
      if (stored && !replaces(statement, stored)) return { outcome: "older" as const, revision: stored.revision, graceStarted: false };
      if (statement.plan === "team" && !wasTeam && locked.plan_type !== "free") {
        throw new ConflictException({ code: "ENTITLEMENT_NOT_MANAGED", message: "The plan of this organization was not set by a payment." });
      }

      await this.repository.saveStatement(tx, statement, now, endsPending(statement, stored, row, requestedAt));
      if (statement.plan === "team") await this.repository.setPlan(tx, organization, "Paid");
      else if (wasTeam) await this.repository.setPlan(tx, organization, "Free");
      // the same grace is in every statement until it ends: only the one that changes the stored time is the start
      const { graceStartedAt, readOnlyAt } = statement;
      const graceStarted = statement.plan === "team" && readOnlyAt !== null && graceStartedAt !== null && stored?.grace_started_at?.getTime() !== graceStartedAt.getTime();
      return { outcome: "applied" as const, revision: statement.revision, graceStarted };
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
 * Whether an applied statement decides a request for fewer seats, or for Free (stored as 1 seat), that has no answer yet: it is the answer
 * to this very request, it was signed after the request could no longer be accepted, or it is newer and says what was asked for. Until
 * then the lower number stays.
 */
function endsPending(statement: EntitlementStatement, stored: Stored | null, row: OrganizationEntitlement | null, requestedAt: Date | null): boolean {
  if (!row || row.pending_seats === null || row.pending_seats_at === null) return false;
  if (requestedAt !== null && row.pending_seats_at.getTime() === requestedAt.getTime()) return true;
  if (statement.issuedAt.getTime() - row.pending_seats_at.getTime() > REQUEST_IS_OVER_MS) return true;
  const newer = !stored || statement.generation > stored.generation || statement.revision > stored.revision;
  if (!newer) return false;
  if (statement.plan === "none") return row.pending_seats === 1;
  // the number that was already there says nothing about a request for Free
  return statement.seats === row.pending_seats && stored?.seats !== row.pending_seats;
}

