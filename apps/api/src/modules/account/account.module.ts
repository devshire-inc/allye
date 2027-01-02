import { Module } from "@nestjs/common";
import { SupabaseModule } from "../../access/supabase/supabase.module.js";
import { BillingModule } from "../billing/billing.module.js";
import { StorageModule } from "../storage/storage.module.js";
import { AccountCleanupService } from "./account-cleanup.service.js";
import { AccountExportService } from "./account-export.service.js";
import { AccountDeletionService } from "./account-deletion.service.js";
import { AccountController } from "./account.controller.js";
import { AccountRepository } from "./account.repository.js";
import { AccountService } from "./account.service.js";
import { TenantPurgeService } from "./tenant-purge.service.js";

/** Account deletion (ALY-245). PrismaService (DatabaseModule) is global; ACCOUNT_CLEANUP_SLEEP is optional (real timers). */
@Module({
  imports: [SupabaseModule, StorageModule, BillingModule],
  controllers: [AccountController],
  providers: [AccountService, AccountRepository, AccountDeletionService, AccountExportService, TenantPurgeService, AccountCleanupService],
})
export class AccountModule {}
