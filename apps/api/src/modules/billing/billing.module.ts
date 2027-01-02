import { Module } from "@nestjs/common";
import { MailModule } from "../../common/mail/mail.module.js";
import { BILLING_SETTINGS, readBillingSettings } from "../../config/billing.js";
import { DatabaseModule } from "../../database/database.module.js";
import { KbSweeperLock } from "../kb/sweepers/sweeper-lock.js";
import { BillingClient } from "./billing-client.js";
import { BillingController } from "./billing.controller.js";
import { BillingJobs } from "./billing.jobs.js";
import { BillingService } from "./billing.service.js";
import { EntitlementController } from "./entitlement.controller.js";
import { EntitlementRepository } from "./entitlement.repository.js";
import { EntitlementService } from "./entitlement.service.js";
import { RefusedStatementLimiter } from "./refused-statement-limiter.js";

/**
 * The public side of team billing (ALY-380 D-141): it learns from signed statements what an organization paid for. Who takes the
 * payments, and every price, is outside this repository.
 */
@Module({
  imports: [DatabaseModule, MailModule],
  controllers: [EntitlementController, BillingController],
  providers: [
    EntitlementService,
    EntitlementRepository,
    RefusedStatementLimiter,
    BillingService,
    BillingClient,
    BillingJobs,
    // it needs only PrismaService; KbModule is not imported
    KbSweeperLock,
    { provide: BILLING_SETTINGS, useFactory: () => readBillingSettings() },
  ],
  exports: [BILLING_SETTINGS, BillingService, EntitlementService],
})
export class BillingModule {}
