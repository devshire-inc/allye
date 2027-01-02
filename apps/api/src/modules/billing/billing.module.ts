import { Module } from "@nestjs/common";
import { BILLING_SETTINGS, readBillingSettings } from "../../config/billing.js";
import { DatabaseModule } from "../../database/database.module.js";
import { EntitlementController } from "./entitlement.controller.js";
import { EntitlementRepository } from "./entitlement.repository.js";
import { EntitlementService } from "./entitlement.service.js";
import { RefusedStatementLimiter } from "./refused-statement-limiter.js";

/**
 * The public side of team billing (ALY-380 D-141): it learns from signed statements what an organization paid for. Who takes the
 * payments, and every price, is outside this repository.
 */
@Module({
  imports: [DatabaseModule],
  controllers: [EntitlementController],
  providers: [EntitlementService, EntitlementRepository, RefusedStatementLimiter, { provide: BILLING_SETTINGS, useFactory: () => readBillingSettings() }],
  exports: [BILLING_SETTINGS],
})
export class BillingModule {}
