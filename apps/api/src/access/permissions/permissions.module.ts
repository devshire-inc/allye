import { Module, Global } from "@nestjs/common";
import { BILLING_SETTINGS, readBillingSettings } from "../../config/billing.js";
import { PermissionsService } from "./permissions.service.js";
import { ReadOnlyCheck } from "./read-only-check.js";

/**
 * 🔐 PERMISSIONS MODULE
 * Global module that provides the PermissionsService for checking user permissions.
 * This module is global so it can be used across the application without importing.
 */
@Global()
@Module({
  // the settings are read here too: BillingModule needs this module for its routes
  providers: [PermissionsService, ReadOnlyCheck, { provide: BILLING_SETTINGS, useFactory: () => readBillingSettings() }],
  exports: [PermissionsService, ReadOnlyCheck],
})
export class PermissionsModule {}
