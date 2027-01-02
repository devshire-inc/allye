import { Injectable } from "@nestjs/common";
import { ClientModule, ModuleAction } from "@prisma/client";
import { PermissionsService } from "../../access/permissions/permissions.service.js";
import { gracePhase } from "../../access/permissions/read-only-check.js";
import { billingUnavailable } from "../../common/http/auth-boundary-error.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { BillingClient, BillingRefusal, type ChangePreview } from "./billing-client.js";
import type { ChangeDto, ChangePreviewDto, CheckoutDto } from "./dto/billing.dto.js";
import { InvalidStatementError } from "./entitlement-statement.js";
import { EntitlementService } from "./entitlement.service.js";

export interface BillingCaller {
  userId: string;
  tenantId: string;
  email: string;
}

/** The answer of GET /api/billing (D-42); the routes that end in a new statement answer the same. */
export interface BillingView {
  state: "none" | "active" | "grace" | "read_only";
  reason: string | null;
  readOnlyAt: Date | null;
  canManage: boolean;
  canMoveToFree: boolean;
  /** For people who manage the organization only. */
  subscription: {
    interval: string | null;
    seats: number | null;
    people: number;
    periodEndsAt: Date | null;
    cancelsAt: Date | null;
    pastDue: boolean;
  } | null;
}

const STATES = { none: "active", grace: "grace", stale: "grace", read_only: "read_only" } as const;

/**
 * What people can read and ask about the payment of their organization (ALY-380 D-42). Reading uses only the stored statement, so it works
 * when the billing service does not. Everything else is passed on to that service; its signed statement alone changes anything here.
 */
@Injectable()
export class BillingService {
  constructor(
    private readonly entitlements: EntitlementService,
    private readonly client: BillingClient,
    private readonly permissions: PermissionsService,
  ) {}

  async read({ userId, tenantId }: Pick<BillingCaller, "userId" | "tenantId">): Promise<BillingView> {
    const { subscription: stored, people } = await this.entitlements.overview(tenantId);
    const canManage = await this.permissions.hasPermission(userId, tenantId, ClientModule.organization, ModuleAction.manage);
    return {
      state: stored ? STATES[gracePhase(stored)] : "none",
      reason: stored?.reason ?? null,
      readOnlyAt: stored?.read_only_at ?? null,
      canManage,
      canMoveToFree: canManage && stored?.live === false && stored.pending_seats === null && people <= 1,
      subscription: canManage && stored
        ? {
            interval: stored.interval,
            seats: stored.seats,
            people,
            periodEndsAt: stored.period_ends_at,
            cancelsAt: stored.cancels_at,
            pastDue: stored.past_due === true,
          }
        : null,
    };
  }

  async checkout({ userId, tenantId, email }: BillingCaller, { interval, seats }: CheckoutDto): Promise<{ checkoutUrl: string }> {
    const { name, people } = await this.entitlements.prepareCheckout(tenantId, seats);
    return this.client.checkout(tenantId, userId, { interval, seats, people, name, email });
  }

  async preview({ userId, tenantId }: BillingCaller, { seats, interval }: ChangePreviewDto): Promise<ChangePreview> {
    const { people } = await this.entitlements.overview(tenantId);
    if (seats !== undefined && seats < people) throw new BillingRefusal("BILLING_SEATS_BELOW_PEOPLE", { people });
    return this.client.preview(tenantId, userId, { seats, interval, people });
  }

  async change(caller: BillingCaller, { previewId, seats, interval }: ChangeDto): Promise<BillingView> {
    const { userId, tenantId } = caller;
    const { people, requestedAt } = await this.entitlements.prepareChange(tenantId, { seats });
    return this.decide(caller, requestedAt, () => this.client.change(tenantId, userId, { previewId, seats, interval, people }, requestedAt ?? undefined));
  }

  portal({ userId, tenantId }: BillingCaller): Promise<{ url: string }> {
    return this.client.portal(tenantId, userId);
  }

  async moveToFree(caller: BillingCaller): Promise<BillingView> {
    const { people, requestedAt } = await this.entitlements.prepareChange(caller.tenantId, "free");
    return this.decide(caller, requestedAt, () => this.client.release(caller.tenantId, caller.userId, people, requestedAt as Date));
  }

  async refresh(caller: BillingCaller): Promise<BillingView> {
    await this.applyNewest(caller.tenantId, caller.userId);
    return this.read(caller);
  }

  /** Asks for the newest statement and applies it. Without an answer that counts: 503 BILLING_UNAVAILABLE, and nothing changed. */
  async applyNewest(organization: string, actor?: string): Promise<void> {
    await this.applyAnswer(await this.client.entitlement(organization, actor), organization, null);
  }

  /**
   * Before an account is deleted with its organization: applies the newest statement, when there is or may be a subscription. Without
   * one it is a 503, so nothing is deleted on a guess (BR-08). AccountDeletionService then decides from the stored state.
   */
  async refreshBeforeDeletion(organization: string): Promise<void> {
    if (!(await this.entitlements.mayHaveSubscription(organization))) return;
    try {
      await this.applyNewest(organization);
    } catch (error) {
      throw error instanceof BillingRefusal ? billingUnavailable() : error;
    }
  }

  /**
   * Sends a request that changes the subscription, once. A refusal means that nothing changed, so a lower number of seats ends with it.
   * Without an answer it stays (BR-03) and the newest statement is asked for, here and then by BillingJobs, until one decides.
   */
  private async decide(caller: BillingCaller, requestedAt: Date | null, send: () => Promise<unknown>): Promise<BillingView> {
    const { tenantId } = caller;
    try {
      await this.applyAnswer(await send(), tenantId, requestedAt);
    } catch (error) {
      if (!(error instanceof BillingRefusal)) this.askAgain(tenantId);
      else if (requestedAt) await this.entitlements.endRequest(tenantId, requestedAt);
      throw error;
    }
    return this.read(caller);
  }

  private async applyAnswer(statement: unknown, organization: string, requestedAt: Date | null): Promise<void> {
    try {
      await this.entitlements.apply(statement, organization, requestedAt);
    } catch (error) {
      if (!(error instanceof InvalidStatementError)) throw error;
      LoggerService.logError("entitlement.rejected", { service: "BillingService", data: { organization, reason: error.fault } });
      throw billingUnavailable();
    }
  }

  /** Not awaited: the person has waited for an answer long enough. A failure is in the log already, and BillingJobs asks again. */
  private askAgain(organization: string): void {
    this.applyNewest(organization).catch(() => undefined);
  }
}
