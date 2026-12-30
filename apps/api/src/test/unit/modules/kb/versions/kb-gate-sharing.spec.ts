import { Test } from "@nestjs/testing";
import { PlanLimitsService } from "../../../../../common/plan-limits/plan-limits.service.js";
import { KbContentValidationGate } from "../../../../../modules/kb/content/content-validation-gate.js";
import { KbLinkTargetsService } from "../../../../../modules/kb/links/kb-link-targets.service.js";
import { KbLinksRepository } from "../../../../../modules/kb/links/kb-links.repository.js";
import { MissionRefResolver } from "../../../../../modules/kb/context/mission-ref.resolver.js";
import { KbPageResolver } from "../../../../../modules/kb/pages/kb-page-resolver.js";
import { KbPagesRepository } from "../../../../../modules/kb/pages/kb-pages.repository.js";
import { KbPagesService } from "../../../../../modules/kb/pages/kb-pages.service.js";
import { KbSaveHookRegistry } from "../../../../../modules/kb/pages/save-hooks.js";
import { KbVersionsRepository } from "../../../../../modules/kb/versions/kb-versions.repository.js";
import { KbVersionsService } from "../../../../../modules/kb/versions/kb-versions.service.js";

describe("KbContentValidationGate wiring (the per-user cap is really per user)", () => {
  it("hands the SAME gate instance to the pages and the versions service", async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        KbContentValidationGate,
        KbPagesService,
        KbVersionsService,
        KbPageResolver,
        KbSaveHookRegistry,
        KbLinkTargetsService,
        { provide: KbLinksRepository, useValue: {} },
        { provide: KbPagesRepository, useValue: {} },
        { provide: KbVersionsRepository, useValue: {} },
        { provide: MissionRefResolver, useValue: {} },
        { provide: PlanLimitsService, useValue: { assertRoom: jest.fn(), assertRoomEarly: jest.fn() } },
      ],
    }).compile();
    const gate = moduleRef.get(KbContentValidationGate);
    const gateOf = (service: object) => (service as unknown as { gate: KbContentValidationGate }).gate;
    expect(gateOf(moduleRef.get(KbPagesService))).toBe(gate);
    expect(gateOf(moduleRef.get(KbVersionsService))).toBe(gate);
    // links (ALY-42.11): both write services get the one targets service, which shares the gate too
    const linkTargets = moduleRef.get(KbLinkTargetsService);
    const targetsOf = (service: object) => (service as unknown as { linkTargets: unknown }).linkTargets;
    expect(targetsOf(moduleRef.get(KbPagesService))).toBe(linkTargets);
    expect(targetsOf(moduleRef.get(KbVersionsService))).toBe(linkTargets);
    expect(gateOf(linkTargets)).toBe(gate);
  });
});
