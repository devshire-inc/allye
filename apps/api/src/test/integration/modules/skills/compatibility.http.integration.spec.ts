import { ForbiddenException, INestApplication, UnauthorizedException, ValidationPipe } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { SkillsController } from "../../../../modules/skills/skills.controller.js";
import { SkillsService } from "../../../../modules/skills/skills.service.js";
import { SkillDistributionService } from "../../../../modules/skills/skill-distribution.service.js";
import { AuthGuard } from "../../../../access/permissions/guards/auth.guard.js";
import { PermissionsGuard } from "../../../../access/permissions/guards/permissions.guard.js";
import { MemoryScopeGuard } from "../../../../modules/memories/memory-scope.guard.js";
import { MemorySkillLinkService } from "../../../../modules/memories/memory-skill-link.service.js";
import { SkillCorrelationService } from "../../../../modules/skills/skill-correlation.service.js";
import { CanonicalSkillValidator } from "../../../../modules/skills/canonical-skill/canonical-skill.validator.js";

describe("compatibility HTTP boundary", () => {
  let app: INestApplication; const evaluateCompatibility = jest.fn(); const readCanonicalArtifact = jest.fn();
  beforeAll(async () => {
    const mod = await Test.createTestingModule({ controllers: [SkillsController], providers: [
      { provide: SkillsService, useValue: { readCanonicalArtifact } }, { provide: SkillDistributionService, useValue: { evaluateCompatibility } },
      { provide: MemorySkillLinkService, useValue: {} }, { provide: SkillCorrelationService, useValue: {} }, { provide: CanonicalSkillValidator, useValue: {} },
    ] }).overrideGuard(AuthGuard).useValue({ canActivate: (ctx: any) => { const req = ctx.switchToHttp().getRequest(); if (!req.headers.authorization) throw new UnauthorizedException(); if (req.headers["x-team-id"] === "foreign-team") throw new ForbiddenException("tenant/team denied"); req.user = { userId: "u", tenantId: "tenant", teamId: "team", permissions: [] }; return true; } }).overrideGuard(PermissionsGuard).useValue({ canActivate: () => true }).overrideGuard(MemoryScopeGuard).useValue({ canActivate: () => true }).compile();
    app = mod.createNestApplication(); app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true })); await app.init();
  });
  afterAll(async () => app.close());
  const path = "/skills/skill-1/releases/release-1/compatibility";
  const body = { canonicalHash: "a".repeat(64), runtime: "codex", contractVersion: "1.0.0", allowExperimental: false };
  beforeEach(() => { evaluateCompatibility.mockReset(); readCanonicalArtifact.mockReset(); });
  it("returns 400 for invalid DTO and never calls the gate service", async () => { await request(app.getHttpServer()).post(path).set("Authorization", "Bearer x").send({ ...body, canonicalHash: "bad" }).expect(400); expect(evaluateCompatibility).not.toHaveBeenCalled(); });
  it.each(["1.0.0", "1.1.0"])("accepts contractVersion %s and forwards it unchanged to the API decision", async (contractVersion) => { evaluateCompatibility.mockResolvedValue({ runtime: "pi", contract_version: contractVersion, state: "compatible", allowed: true }); const response = await request(app.getHttpServer()).post(path).set("Authorization", "Bearer x").send({ ...body, runtime: "pi", contractVersion }).expect(200); expect(evaluateCompatibility).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ runtime: "pi", contractVersion })); expect(response.body).toMatchObject({ contract_version: contractVersion }); });
  it("returns 401 without a user and never calls the gate service", async () => { await request(app.getHttpServer()).post(path).send(body).expect(401); expect(evaluateCompatibility).not.toHaveBeenCalled(); });
  it("returns 403 for an authenticated foreign tenant/team before evaluation", async () => { await request(app.getHttpServer()).post(path).set("Authorization", "Bearer x").set("X-Team-Id", "foreign-team").send(body).expect(403); expect(evaluateCompatibility).not.toHaveBeenCalled(); });
  it("returns the canonical artifact composed with the API decision", async () => { readCanonicalArtifact.mockResolvedValue({ release_id:"release-1", canonical_hash:"a".repeat(64), files:[], integrity:{valid:true} }); evaluateCompatibility.mockResolvedValue({ release_id:"release-1", canonical_hash:"a".repeat(64), runtime:"codex", contract_version:"1.0.0", state:"experimental", allowed:false, adapter:"codex-workspace", adapter_version:"1.0.0" }); const response = await request(app.getHttpServer()).post("/skills/skill-1/releases/release-1/artifact/compatibility").set("Authorization","Bearer x").send(body).expect(200); expect(response.body).toMatchObject({ release_id:"release-1", canonical_hash:"a".repeat(64), distribution_decision:{runtime:"codex",contract_version:"1.0.0",adapter:"codex-workspace"} }); });
});
