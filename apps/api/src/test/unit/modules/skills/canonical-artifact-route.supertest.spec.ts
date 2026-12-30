import { ForbiddenException, HttpException, INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SkillsController } from "../../../../modules/skills/skills.controller.js";
import { SkillsService } from "../../../../modules/skills/skills.service.js";
import { SkillsRepository } from "../../../../modules/skills/infrastructure/skills.repository.js";
import { SkillLifecycleRepository } from "../../../../modules/skills/infrastructure/skill-lifecycle.repository.js";
import { AuthGuard } from "../../../../access/permissions/guards/auth.guard.js";
import { PatService } from "../../../../access/pat/pat.service.js";
import { JwtService } from "../../../../access/jwt/jwt.service.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { SupabaseService } from "../../../../access/supabase/supabase.service.js";
import { PermissionsGuard } from "../../../../access/permissions/guards/permissions.guard.js";
import { MemoryScopeGuard } from "../../../../modules/memories/memory-scope.guard.js";
import { MemorySkillLinkService } from "../../../../modules/memories/memory-skill-link.service.js";
import { SkillCorrelationService } from "../../../../modules/skills/skill-correlation.service.js";
import { SkillDistributionService } from "../../../../modules/skills/skill-distribution.service.js";
import { CanonicalSkillValidator } from "../../../../modules/skills/canonical-skill/canonical-skill.validator.js";

describe("canonical artifact HTTP route", () => {
  let app: INestApplication; const readCanonicalArtifact = jest.fn(); const repository = { get: jest.fn() }; const lifecycle = { readCanonicalArtifact };
  beforeEach(async () => {
    const module = await Test.createTestingModule({ controllers: [SkillsController], providers: [
      SkillsService, AuthGuard, { provide: SkillsRepository, useValue: repository }, { provide: SkillLifecycleRepository, useValue: lifecycle }, { provide: PatService, useValue: { resolveBearer: (value: string) => value === "Bearer pat_valid" ? { ownerId: "u", tenantId: "t", teamIds: ["team"], patId: "pat-1", scopes: ["read:skills"], scopeState: "scoped" } : null } }, { provide: JwtService, useValue: { verifySkillDistributionExecutionBearer: async () => null, verifyBearer: async () => { throw new HttpException("Missing Authorization header", 401); } } }, { provide: PrismaService, useValue: {} }, { provide: SupabaseService, useValue: {} }, { provide: MemorySkillLinkService, useValue: {} }, { provide: SkillCorrelationService, useValue: {} }, { provide: SkillDistributionService, useValue: {} }, { provide: CanonicalSkillValidator, useValue: {} },
    ] }).overrideGuard(PermissionsGuard).useValue({ canActivate: () => true }).overrideGuard(MemoryScopeGuard).useValue({ canActivate: () => true }).compile();
    app = module.createNestApplication(); await app.init(); readCanonicalArtifact.mockReset(); repository.get.mockResolvedValue({ id: "skill", scope: "team", team_id: "team", tenant_id: "t", author_id: "u", is_active: true, approved_revision_id: "revision-1", approved_revision: { id: "revision-1", status: "approved" } });
  });
  afterEach(async () => app.close());
  it("forwards authenticated route/hash parameters", async () => {
    const digest = "16a2e4dcf2326151626dc42c1e786db3bdcb8cc9d18b9ed51f287bfc1529a775";
    const snapshot = { revision_id: "revision-1", revision: { id: "revision-1", version: "1.2.3" }, package_digest: digest, manifest: { sha256: digest, files: [{ path: "SKILL.md", bytes: 8, sha256: "6504f2de0a1febf7492c3b98f93d9ab49558eb364607a706f02fe9a75aa7f75b" }, { path: "references/a.md", bytes: 1, sha256: "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb" }] }, origin: { repository: "allye/skills", commit: "abc123" }, license: null, compatibility: null, validation_result: { valid: true }, files: [{ path: "SKILL.md", content: Buffer.from("# skill\n"), byte_length: 8, sha256: "6504f2de0a1febf7492c3b98f93d9ab49558eb364607a706f02fe9a75aa7f75b", kind: "file" }, { path: "references/a.md", content: Buffer.from("a"), byte_length: 1, sha256: "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb", kind: "file" }] };
    readCanonicalArtifact.mockResolvedValue(snapshot);
    const response = await request(app.getHttpServer()).get(`/skills/skill/releases/revision-1/artifact?canonicalHash=${digest}&requireCurrent=false`).set("Authorization", "Bearer pat_valid").expect(200);
    const httpSnapshot = JSON.parse(readFileSync(resolve(process.cwd(), "src/test/fixtures/canonical-artifact-http.json"), "utf8"));
    expect(response.body).toEqual(httpSnapshot);
    expect(response.body.files[0]).toHaveProperty("bytes_base64");
    expect(response.body.compatibility_matrix.profiles).toHaveLength(8);
    expect(readCanonicalArtifact).toHaveBeenCalledWith("skill", "revision-1");
  });
  it("returns 401 at the real AuthGuard boundary without calling service persistence", async () => {
    await request(app.getHttpServer()).get(`/skills/skill/releases/revision-1/artifact?canonicalHash=${"a".repeat(64)}`).expect(401);
    expect(repository.get).not.toHaveBeenCalled(); expect(readCanonicalArtifact).not.toHaveBeenCalled();
  });
  it("maps a real service authorization exception to HTTP 403", async () => {
    readCanonicalArtifact.mockRejectedValue(new ForbiddenException("denied"));
    const response = await request(app.getHttpServer()).get(`/skills/skill/releases/revision-1/artifact?canonicalHash=${"16a2e4dcf2326151626dc42c1e786db3bdcb8cc9d18b9ed51f287bfc1529a775"}`).set("Authorization", "Bearer pat_valid").expect(403);
    expect(response.body).toEqual(expect.objectContaining({ message: "denied", statusCode: 403 }));
  });
});
