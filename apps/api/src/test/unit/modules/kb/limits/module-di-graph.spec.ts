import { MODULE_METADATA } from "@nestjs/common/constants";
import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { PlanLimitsService } from "../../../../../common/plan-limits/plan-limits.service.js";
import { PermissionsService } from "../../../../../access/permissions/permissions.service.js";
import { PrismaService } from "../../../../../database/prisma.service.js";
import { KbContentValidationGate } from "../../../../../modules/kb/content/content-validation-gate.js";
import { KbModule } from "../../../../../modules/kb/kb.module.js";
import { KbLimitsConfig, KB_LIMIT_ENV } from "../../../../../modules/kb/limits/kb-limits-config.js";
import { KbRateLimiter, KbRateStore } from "../../../../../modules/kb/limits/kb-rate-limiter.js";
import { KbLinkTargetsService } from "../../../../../modules/kb/links/kb-link-targets.service.js";
import { KbMoveService } from "../../../../../modules/kb/move/move.service.js";
import { KbPagesService } from "../../../../../modules/kb/pages/kb-pages.service.js";
import { KbSectionsService } from "../../../../../modules/kb/sections/kb-sections.service.js";
import { KbSpaceActivityService } from "../../../../../modules/kb/spaces/kb-space-activity.service.js";
import { KbPurgeNowService } from "../../../../../modules/kb/trash/purge-now.service.js";
import { KbTrashService } from "../../../../../modules/kb/trash/trash.service.js";
import { KbVersionsService } from "../../../../../modules/kb/versions/kb-versions.service.js";
import { KbAttachmentsService } from "../../../../../modules/kb/attachments/attachments.service.js";
import { KbAttachmentDownloadService } from "../../../../../modules/kb/attachments/download.service.js";
import { KbPresenceService } from "../../../../../modules/kb/presence/presence.service.js";
import { KbAttachmentQuota } from "../../../../../modules/kb/attachments/attachment-quota.js";
import { KbCapsHooksRegistrar } from "../../../../../modules/kb/limits/kb-caps.hook.js";
import { KbSaveHookRegistry } from "../../../../../modules/kb/pages/save-hooks.js";
import { KbEmbedder } from "../../../../../modules/kb/search/kb-embedder.js";
import { KbEmbeddingConfig } from "../../../../../modules/kb/search/kb-embedding-config.js";
import { KbEmbeddingStateRepository } from "../../../../../modules/kb/search/infrastructure/kb-embedding-state.repository.js";
import { KbTenantSettingsRepository } from "../../../../../modules/kb/search/infrastructure/kb-tenant-settings.repository.js";
import { KbSearchService } from "../../../../../modules/kb/search/search.service.js";

jest.mock("../../../../../modules/kb/content-guard/index.js", () => ({
  ...jest.requireActual("../../../../../modules/kb/content-guard/index.js"),
  extractLinksIsolated: jest.fn(async () => ({ links: { pageShortIds: ["Zq4Rt8Wn2c"], specKeys: [] } })),
}));

/**
 * The REAL provider list of KbModule (the module's own metadata), with the database, the permission
 * service and the configuration stubbed: proves the shared limiter wiring of the DI graph, not a hand
 * built constructor call.
 */
describe("KbModule DI graph: one KbRateLimiter and one KbLimitsConfig for every write service", () => {
  async function graph(env: Record<string, string> = {}) {
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, KbModule) as unknown[];
    const moduleRef = await Test.createTestingModule({
      providers: [
        ...providers,
        { provide: PrismaService, useValue: {} },
        { provide: PermissionsService, useValue: {} },
        { provide: PlanLimitsService, useValue: { assertRoom: jest.fn(), assertRoomEarly: jest.fn() } },
        { provide: ConfigService, useValue: { get: (name: string) => env[name] } },
        { provide: KbEmbedder, useValue: { embedDocument: jest.fn(), embedQuery: jest.fn() } },
      ] as never,
    }).compile();
    return moduleRef;
  }
  const rateOf = (service: object) => (service as unknown as { rates: KbRateLimiter }).rates;
  const limitsOf = (service: object) => (service as unknown as { limits: unknown }).limits;

  it("pages, sections, versions, move, trash, purge on demand, space activity, presence, link targets, attachments and downloads hold the SAME limiter", async () => {
    const m = await graph();
    const limiter = m.get(KbRateLimiter);
    for (const token of [KbPagesService, KbSectionsService, KbVersionsService, KbMoveService, KbTrashService, KbPurgeNowService, KbSpaceActivityService, KbPresenceService, KbLinkTargetsService, KbAttachmentsService, KbAttachmentDownloadService]) {
      expect({ token: token.name, same: rateOf(m.get(token as never)) === limiter }).toEqual({ token: token.name, same: true });
    }
    expect(m.get(KbRateStore)).toBeDefined();
    expect(m.get(KbLimitsConfig)).toBe(m.get(KbLimitsConfig));
  });

  it("one `saves` budget is spent by the link-extraction path of every write service (shared singleton)", async () => {
    const m = await graph({ [KB_LIMIT_ENV.savesPerMinute]: "4" });
    const limiter = m.get(KbRateLimiter);
    const spy = jest.spyOn(limiter, "consume");
    const targets = m.get(KbLinkTargetsService);
    const principal = { userId: "u1", tenantId: "t1", teamIds: [], permissions: new Set<string>(), active: true };
    // the link repository is not reached: resolution is stubbed out below the limiter
    (targets as unknown as { repository: unknown }).repository = { resolvePageIds: async () => [], resolveSpecIds: async () => [] };
    for (let i = 0; i < 4; i += 1) await targets.prepare(principal as never, "see [x](kb-page:Zq4Rt8Wn2c)");
    const refused = await targets.prepare(principal as never, "see [x](kb-page:Zq4Rt8Wn2c)").catch((e) => e);
    expect(refused.getResponse()).toMatchObject({ details: { limit: "saves_per_minute" } });
    // a section/save of the same user now sees the spent budget, because it is the same instance
    await expect(rateOf(m.get(KbVersionsService)).consume(principal, "saves")).rejects.toMatchObject({
      response: { details: { limit: "saves_per_minute" } },
    });
    await expect(rateOf(m.get(KbSectionsService)).consume(principal, "saves", { weight: 2 })).rejects.toBeDefined();
    expect(spy).toHaveBeenCalled();
  });

  it("the configured numbers reach the services through the one KbLimitsConfig", async () => {
    const m = await graph({ [KB_LIMIT_ENV.depth]: "3", [KB_LIMIT_ENV.contentChars]: "1234" });
    const cfg = m.get(KbLimitsConfig).values;
    expect(cfg.depth).toBe(3);
    for (const token of [KbPagesService, KbSectionsService, KbVersionsService, KbMoveService, KbTrashService]) {
      expect(limitsOf(m.get(token as never))).toBe(cfg);
    }
    expect(m.get(KbAttachmentQuota)).toBeDefined();
    expect(m.get(KbContentValidationGate)).toBeDefined();
  });

  it("the caps registrar registers daily-caps and agent-caps in the module's registry", async () => {
    const m = await graph();
    const registry = m.get(KbSaveHookRegistry);
    m.get(KbCapsHooksRegistrar).onModuleInit();
    const names = (registry as unknown as { hooks: Array<{ name: string }> }).hooks.map((h) => h.name);
    expect(names).toEqual(expect.arrayContaining(["daily-caps", "agent-caps"]));
  });

  it("the search service gets the embedding seam (port, config, tenant flag reader, current-model reader) from the graph (ALY-48)", async () => {
    const m = await graph();
    const search = m.get(KbSearchService) as unknown as Record<string, unknown>;
    expect(search.embedder).toBe(m.get(KbEmbedder));
    expect(search.embeddingConfig).toBe(m.get(KbEmbeddingConfig));
    expect(search.tenantSettings).toBe(m.get(KbTenantSettingsRepository));
    expect(search.embeddingState).toBe(m.get(KbEmbeddingStateRepository));
  });
});
