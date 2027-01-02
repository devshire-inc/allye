import { Inject, Injectable } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { LoggerService } from "../../common/logging/logger.service.js";
import { BILLING_SETTINGS, type BillingSettings } from "../../config/billing.js";
import { KbSweeperLock } from "../kb/sweepers/sweeper-lock.js";
import { BillingClient } from "./billing-client.js";
import { BillingService } from "./billing.service.js";
import { EntitlementService } from "./entitlement.service.js";

/** Bounds one run; the rest follows 5 minutes later. */
const UNDECIDED_PER_RUN = 100;
const UNDECIDED_TIMEOUT_MS = 4 * 60 * 1000;

/**
 * The work of billing that nobody asks for (ALY-380 AC-09, AC-18, BR-03). Only one instance does each at a time: the transaction of the
 * lock does nothing else and holds no row, so a request that waits for an answer keeps nobody waiting. Without billing nothing is read.
 */
@Injectable()
export class BillingJobs {
  constructor(
    @Inject(BILLING_SETTINGS) private readonly settings: BillingSettings | null,
    private readonly lock: KbSweeperLock,
    private readonly entitlements: EntitlementService,
    private readonly billing: BillingService,
    private readonly client: BillingClient,
  ) {}

  /** Tells the billing service which organizations are on a paid plan, so that it finds a plan that nobody paid for. */
  @Cron("17 4 * * *", { timeZone: "UTC" })
  sendPaidOrganizations(): Promise<void> {
    return this.run("paid-organizations", async () => this.client.paidOrganizations(await this.entitlements.listPaid()));
  }

  /** Alerts for each organization that would be read-only if its state were not too old. */
  @Cron("27 4 * * *", { timeZone: "UTC" })
  reportStale(): Promise<void> {
    return this.run("stale", async () => {
      for (const organization of await this.entitlements.listStale(new Date())) {
        LoggerService.logError("entitlement.stale", { service: "BillingJobs", data: { organization } });
      }
    });
  }

  /** Asks for the newest statement of each organization with a request for fewer seats, or for Free, that never got an answer. */
  @Cron("*/5 * * * *")
  askForUndecided(): Promise<void> {
    return this.run(
      "undecided",
      async () => {
        for (const organization of await this.entitlements.listUndecided(new Date(), UNDECIDED_PER_RUN)) {
          try {
            await this.billing.applyNewest(organization);
          } catch (error) {
            // one organization must not keep the others waiting, but a service that does not answer would for each
            if (codeOf(error) === "BILLING_UNAVAILABLE") return;
            this.logFailure("undecided", error, organization);
          }
        }
      },
      UNDECIDED_TIMEOUT_MS,
    );
  }

  /** Never throws out of the timer. */
  private async run(name: string, work: () => Promise<void>, timeoutMs?: number): Promise<void> {
    if (this.settings === null) return;
    try {
      await this.lock.runExclusive(`billing:${name}`, async () => (await work(), true), { timeoutMs });
    } catch (error) {
      this.logFailure(name, error);
    }
  }

  private logFailure(job: string, error: unknown, organization?: string): void {
    LoggerService.logError("billing.job_failed", { service: "BillingJobs", data: { job, code: codeOf(error) ?? "UNEXPECTED", ...(organization && { organization }) } });
  }
}

/** The code of a refusal or of a database error; never a message. */
function codeOf(error: unknown): string | undefined {
  const { code, response } = (error ?? {}) as { code?: unknown; response?: { code?: unknown } };
  const found = code ?? response?.code;
  return typeof found === "string" ? found : undefined;
}
