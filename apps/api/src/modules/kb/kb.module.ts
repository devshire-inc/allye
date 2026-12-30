import { Module } from "@nestjs/common";
import { KbAttachmentCopier } from "./attachments/attachment-copy.js";
import { KbAttachmentQuota } from "./attachments/attachment-quota.js";
import { KbAttachmentsPurgeRegistrar } from "./attachments/attachments-purge.contributor.js";
import { KbAttachmentsController } from "./attachments/attachments.controller.js";
import { KbAttachmentDownloadService } from "./attachments/download.service.js";
import { KbAttachmentOrphanSweeper } from "./attachments/orphans.sweeper.js";
import { KbAttachmentsRepository } from "./attachments/attachments.repository.js";
import { KbAttachmentsService } from "./attachments/attachments.service.js";
import { KbObjectStorage } from "./attachments/kb-object-storage.js";
import { SupabaseKbObjectStorage } from "./attachments/supabase-kb-object-storage.js";
import { KbContentValidationGate } from "./content/content-validation-gate.js";
import { MissionRefRepository } from "./context/mission-ref.repository.js";
import { MissionRefResolver } from "./context/mission-ref.resolver.js";
import { KbCapsHooksRegistrar } from "./limits/kb-caps.hook.js";
import { KbLimitsConfig } from "./limits/kb-limits-config.js";
import { InMemoryKbRateStore, KbRateLimiter, KbRateStore } from "./limits/kb-rate-limiter.js";
import { KbVersionBytesMetric } from "./limits/version-bytes.metric.js";
import { KbLinkTargetsService } from "./links/kb-link-targets.service.js";
import { KbLinksController } from "./links/kb-links.controller.js";
import { KbLinksHookRegistrar } from "./links/kb-links.hook.js";
import { KbLinksRepository } from "./links/kb-links.repository.js";
import { KbLinksService } from "./links/kb-links.service.js";
import { KbMoveController } from "./move/move.controller.js";
import { KbMoveService } from "./move/move.service.js";
import { KbSectionsController } from "./sections/kb-sections.controller.js";
import { KbSectionsService } from "./sections/kb-sections.service.js";
import { KbPresenceController } from "./presence/presence.controller.js";
import { KbPresenceService } from "./presence/presence.service.js";
import { KbPresenceStore } from "./presence/presence-store.js";
import { KbCaptureController } from "./personal/capture.controller.js";
import { KbCaptureService } from "./personal/capture.service.js";
import { KbCopyController } from "./pages/copy.controller.js";
import { KbCopyService } from "./pages/copy.service.js";
import { KbPageResolver } from "./pages/kb-page-resolver.js";
import { KbPagesController } from "./pages/kb-pages.controller.js";
import { KbPagesRepository } from "./pages/kb-pages.repository.js";
import { KbPagesService } from "./pages/kb-pages.service.js";
import { KbSaveHookRegistry } from "./pages/save-hooks.js";
import { EmbedStep } from "./search/embed.step.js";
import { KbChunksRepository } from "./search/infrastructure/kb-chunks.repository.js";
import { KbEmbeddingStateRepository } from "./search/infrastructure/kb-embedding-state.repository.js";
import { KbEmbeddingConfig } from "./search/kb-embedding-config.js";
import { KbModelChangeDetector } from "./search/model-change.js";
import { KbSearchRepository } from "./search/infrastructure/kb-search.repository.js";
import { KbSearchController } from "./search/search.controller.js";
import { KbSearchService } from "./search/search.service.js";
import { KbTenantSettingsRepository } from "./search/infrastructure/kb-tenant-settings.repository.js";
import { KbTenantSettingsController } from "./search/tenant-settings.controller.js";
import { KbTenantSettingsService } from "./search/tenant-settings.service.js";
import { ReindexService } from "./search/reindex.service.js";
import { KbReindexSweeper } from "./search/reindex.sweeper.js";
import { KbPrincipalService } from "./policy/kb-principal.service.js";
import { PurgeContributorRegistry } from "./purge/purge-contributor.js";
import { KbSpaceActivityController } from "./spaces/kb-space-activity.controller.js";
import { KbSpaceActivityRepository } from "./spaces/kb-space-activity.repository.js";
import { KbSpaceActivityService } from "./spaces/kb-space-activity.service.js";
import { KbSpacesController } from "./spaces/kb-spaces.controller.js";
import { KbSpacesRepository } from "./spaces/kb-spaces.repository.js";
import { KbSpacesService } from "./spaces/kb-spaces.service.js";
import { KbSweeperLock } from "./sweepers/sweeper-lock.js";
import { KbBuiltinPurgeContributors } from "./trash/builtin-purge-contributors.js";
import { KbTrashRepository } from "./trash/kb-trash.repository.js";
import { KbPurgeNowService } from "./trash/purge-now.service.js";
import { KbPurgeSweeper } from "./trash/purge.sweeper.js";
import { KbTrashPurgeController } from "./trash/trash-purge.controller.js";
import { KbTrashController } from "./trash/trash.controller.js";
import { KbTrashService } from "./trash/trash.service.js";
import { KbTrashedGuardRegistrar } from "./trash/trashed-guard.hook.js";
import { KbUsageController } from "./usage/kb-usage.controller.js";
import { KbUsageRepository } from "./usage/kb-usage.repository.js";
import { KbUsageService } from "./usage/kb-usage.service.js";
import { KbSessionSweeper } from "./versions/kb-session-sweeper.js";
import { KbVersionsController } from "./versions/kb-versions.controller.js";
import { KbVersionsRepository } from "./versions/kb-versions.repository.js";
import { KbVersionsService } from "./versions/kb-versions.service.js";
import { KbRedactRepository } from "./versions/redact.repository.js";
import { KbRedactService } from "./versions/redact.service.js";

/**
 * Knowledge base module (ALY-42). PrismaService (global DatabaseModule) and PermissionsService
 * (global PermissionsModule) come from the global modules, like the projects module.
 *
 * Boundaries (spec ALY-42, D-10): independent of the old documentation and storage modules, and of
 * llm, memories and embeddings; nothing here imports ProjectsModule or UsersModule. Those modules
 * call the plain provisioning functions of `spaces/kb-space-provisioning.ts` directly, so there is
 * no circular module import.
 *
 * Policy: `policy/kb-policy.ts` and `readable-space-ids.ts` are pure functions, not providers.
 * Links (ALY-42.11): the `links` save hook registers right after `trashed-guard` (provider order);
 * `KbLinkTargetsService` is exported so the copy and migration slices can resolve targets before their transaction.
 * Attachments OPS PRECONDITION: the bucket (`KB_ATTACHMENTS_BUCKET`, default `kb-attachments`) must be
 * PRIVATE with file_size_limit 25 MiB and allowed_mime_types png, jpeg, webp, gif, pdf, text/plain,
 * text/csv (see attachments/attachment-config.ts); the application does not create it.
 * Attachments (ALY-42.12): `KbObjectStorage` is a port (abstract class token) wrapping the Supabase
 * client without importing the storage module; `KbAttachmentQuota` is exported for the copy slice.
 * Downloads and cleanup (ALY-42.13): `KbAttachmentDownloadService` (signed reads, batched signing) and
 * `KbAttachmentOrphanSweeper` (`@Cron`, `KbSweeperLock`) live in `attachments/`.
 * Limits (ALY-42.14): `KbLimitsConfig` (effective D-19 caps from `KB_LIMIT_*` / `KB_RATE_*`), `KbRateLimiter`
 * over the swappable `KbRateStore` (per instance, in memory), the `daily-caps` and `agent-caps` save hooks
 * (`KbCapsHooksRegistrar`, counted from the tables) and the daily `kb_version_bytes` metric
 * (`KbVersionBytesMetric`, `@Cron` + `KbSweeperLock`). `KbRateLimiter` is exported for the copy, capture and
 * migration slices (the migration source is exempt from rates only).
 * Capture and copy (ALY-42.21): `personal/` (Inbox capture) and `pages/copy.service.ts` (copy to space with
 * `attachments/attachment-copy.ts`) both create through `KbPagesService.createWithExtras`, the one create path.
 * Extension points for later slices: `KbSaveHookRegistry` (hooks register in their module's
 * `onModuleInit`), `PurgeContributorRegistry`, `KbSweeperLock`, `MissionRefResolver`.
 */
@Module({
  controllers: [KbSpacesController, KbSpaceActivityController, KbPagesController, KbUsageController, KbVersionsController, KbPresenceController, KbMoveController, KbSectionsController, KbTrashController, KbTrashPurgeController, KbLinksController, KbSearchController, KbAttachmentsController, KbCopyController, KbCaptureController, KbTenantSettingsController],
  providers: [
    KbContentValidationGate,
    KbPrincipalService,
    KbSpacesRepository,
    KbSpacesService,
    // Space activity (ALY-158): one read statement, the `searches` budget.
    KbSpaceActivityRepository,
    KbSpaceActivityService,
    KbPagesRepository,
    KbPageResolver,
    KbPagesService,
    KbUsageRepository,
    KbUsageService,
    KbVersionsRepository,
    KbVersionsService,
    KbRedactRepository,
    KbRedactService,
    KbSessionSweeper,
    KbPresenceStore,
    KbMoveService,
    KbSectionsService,
    KbTrashRepository,
    KbTrashService,
    KbPurgeSweeper,
    // Purge on demand (ALY-158): AuditService is resolved lazily through ModuleRef, no module import.
    KbPurgeNowService,
    KbBuiltinPurgeContributors,
    KbTrashedGuardRegistrar,
    // `daily-caps` and `agent-caps` (ALY-42.14) register right after `trashed-guard`, before `links`.
    KbCapsHooksRegistrar,
    KbLimitsConfig,
    { provide: KbRateStore, useFactory: () => new InMemoryKbRateStore() },
    KbRateLimiter,
    KbVersionBytesMetric,
    KbLinksRepository,
    KbLinkTargetsService,
    KbLinksService,
    KbLinksHookRegistrar,
    KbPresenceService,
    KbAttachmentsRepository,
    KbAttachmentQuota,
    KbAttachmentsService,
    KbAttachmentDownloadService,
    KbAttachmentCopier,
    KbCopyService,
    KbCaptureService,
    KbAttachmentOrphanSweeper,
    // Search indexing (ALY-43.2): the dirty-page chunk writer and its sweeper.
    KbChunksRepository,
    // Embed step (ALY-48): KbEmbedder comes from the @Global KbEmbeddingBridgeModule (no module import here).
    KbEmbeddingConfig,
    KbEmbeddingStateRepository,
    // Model-change detection from embed-step results (ALY-48.3, C8).
    KbModelChangeDetector,
    EmbedStep,
    ReindexService,
    KbReindexSweeper,
    // Full-text search (ALY-43.3).
    KbSearchRepository,
    KbSearchService,
    // Tenant embeddings setting (ALY-48 AC-05).
    KbTenantSettingsRepository,
    KbTenantSettingsService,
    { provide: KbObjectStorage, useClass: SupabaseKbObjectStorage },
    KbAttachmentsPurgeRegistrar,
    MissionRefRepository,
    MissionRefResolver,
    KbSaveHookRegistry,
    PurgeContributorRegistry,
    KbSweeperLock,
  ],
  exports: [
    KbContentValidationGate,
    KbPrincipalService,
    KbSpacesService,
    KbPageResolver,
    KbPagesService,
    KbVersionsService,
    KbMoveService,
    KbTrashService,
    KbLinkTargetsService,
    KbRateLimiter,
    KbLimitsConfig,
    KbAttachmentQuota,
    KbObjectStorage,
    MissionRefResolver,
    KbSaveHookRegistry,
    PurgeContributorRegistry,
    KbSweeperLock,
  ],
})
export class KbModule {}
