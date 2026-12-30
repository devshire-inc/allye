import { INestApplication, ValidationPipe } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AuthGuard } from "../../../../access/permissions/guards/auth.guard.js";
import { JwtService } from "../../../../access/jwt/jwt.service.js";
import { PatService } from "../../../../access/pat/pat.service.js";
import { PermissionsGuard } from "../../../../access/permissions/guards/permissions.guard.js";
import { PermissionsService } from "../../../../access/permissions/permissions.service.js";
import { SupabaseService } from "../../../../access/supabase/supabase.service.js";
import { PrismaService } from "../../../../database/prisma.service.js";
import { MemorySkillLinkService } from "../../../../modules/memories/memory-skill-link.service.js";
import { SkillCorrelationService } from "../../../../modules/skills/skill-correlation.service.js";
import { SkillDistributionService } from "../../../../modules/skills/skill-distribution.service.js";
import { SkillDistributionGateService } from "../../../../modules/skills/skill-distribution-gate.service.js";
import { COMPATIBILITY_MATRIX_V1_PROVIDER } from "../../../../modules/skills/canonical-skill/compatibility-matrix.v1.js";
import { SkillDistributionRepository } from "../../../../modules/skills/infrastructure/skill-distribution.repository.js";
import { SkillsController } from "../../../../modules/skills/skills.controller.js";
import { SkillsRepository } from "../../../../modules/skills/infrastructure/skills.repository.js";
import { SkillsService } from "../../../../modules/skills/skills.service.js";
import { CanonicalSkillValidator } from "../../../../modules/skills/canonical-skill/canonical-skill.validator.js";

const TENANT_ID = "00000000-0000-0000-0000-000000000001";
const TEAM_ID = "00000000-0000-0000-0000-000000000002";
const SKILL_ID = "00000000-0000-0000-0000-000000000003";
const TARGET_USER_ID = "11111111-1111-4111-8111-111111111114";

const actors = {
  teamOwner: "00000000-0000-0000-0000-000000000011",
  teamAdmin: "00000000-0000-0000-0000-000000000012",
  organizationOwner: "00000000-0000-0000-0000-000000000013",
  manageOnly: "00000000-0000-0000-0000-000000000014",
  member: "00000000-0000-0000-0000-000000000015",
} as const;

type Scenario = {
  label: keyof typeof actors;
  actorId: string;
  scope: "team" | "organization";
  role?: "owner" | "admin" | "member";
  hasManagePermission?: boolean;
  expectedStatus: number;
};

/** A person who is in no team names none: a write that names a foreign team is refused before the service is asked. */
const teamHeader = (scenario: Scenario): Record<string, string> => (scenario.scope === "team" ? { "X-Team-Id": TEAM_ID } : {});

describe("maintainer grant REST authorization pipeline", () => {
  let app: INestApplication;
  let currentScenario: Scenario;
  let currentGrant: any = null;
  let prisma: any;
  let jwt: {
    verifyBearer: jest.Mock;
    verifySkillDistributionExecutionBearer: jest.Mock;
  };

  const scenarios: Scenario[] = [
    {
      label: "teamOwner",
      actorId: actors.teamOwner,
      scope: "team",
      role: "owner",
      expectedStatus: 403,
    },
    {
      label: "teamAdmin",
      actorId: actors.teamAdmin,
      scope: "team",
      role: "admin",
      expectedStatus: 403,
    },
    {
      label: "organizationOwner",
      actorId: actors.organizationOwner,
      scope: "organization",
      expectedStatus: 403,
    },
    {
      label: "manageOnly",
      actorId: actors.manageOnly,
      scope: "organization",
      hasManagePermission: true,
      expectedStatus: 201,
    },
    {
      label: "member",
      actorId: actors.member,
      scope: "team",
      role: "member",
      expectedStatus: 403,
    },
  ];

  beforeAll(async () => {
    currentScenario = scenarios[0];
    jwt = {
      verifyBearer: jest.fn(),
      verifySkillDistributionExecutionBearer: jest.fn().mockResolvedValue(null),
    };

    prisma = {
      user: { findFirst: jest.fn() },
      tenant: { findUnique: jest.fn() },
      teamMember: { findUnique: jest.fn() },
      tenantUser: { findFirst: jest.fn() },
      accessGroupPermission: { findFirst: jest.fn() },
      skill: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
      },
      skillMaintainerGrant: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      skillMaintainerGrantAudit: { create: jest.fn(), findMany: jest.fn() },
      $transaction: jest.fn(),
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    prisma.$transaction.mockImplementation(async (callback: (tx: any) => unknown) => callback(prisma));

    const moduleRef = await Test.createTestingModule({
      controllers: [SkillsController],
      providers: [
        SkillsService,
        SkillsRepository,
        SkillDistributionRepository,
        COMPATIBILITY_MATRIX_V1_PROVIDER,
        SkillDistributionGateService,
        SkillDistributionService,
        PermissionsService,
        AuthGuard,
        PermissionsGuard,
        { provide: JwtService, useValue: jwt },
        { provide: PatService, useValue: { resolveBearer: jest.fn().mockResolvedValue(null) } },
        { provide: PrismaService, useValue: prisma },
        { provide: SupabaseService, useValue: { listMfaFactors: jest.fn() } },
        { provide: MemorySkillLinkService, useValue: {} },
        { provide: SkillCorrelationService, useValue: {} },
        { provide: CanonicalSkillValidator, useValue: { validate: jest.fn() } },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
  });

  beforeEach(() => {
    currentGrant = null;
    jwt.verifyBearer.mockImplementation(async () => ({
      userId: currentScenario.actorId,
      tenantId: TENANT_ID,
      email: "actor@example.com",
      name: currentScenario.label,
    }));

    prisma.user.findFirst.mockImplementation(async () => ({
      status: "active",
      tenant_users: [{
        status: "active",
        tenant: { id: TENANT_ID, status: "active", mfa_required: false },
        access_groups: [],
      }],
      team_members: currentScenario.scope === "team"
        ? [{ team_id: TEAM_ID, team: { tenant_id: TENANT_ID } }]
        : [],
    }));
    prisma.tenant.findUnique.mockResolvedValue({
      user_id: currentScenario.label === "organizationOwner"
        ? currentScenario.actorId
        : actors.organizationOwner,
    });
    prisma.teamMember.findUnique.mockImplementation(async ({ where }: any) => {
      const userId = where.user_id_team_id?.user_id ?? where.user_id;
      return {
        role: userId === currentScenario.actorId ? currentScenario.role : "member",
        team: { tenant_id: TENANT_ID },
      };
    });
    prisma.tenantUser.findFirst.mockResolvedValue({ id: "tenant-user-1" });
    prisma.accessGroupPermission.findFirst.mockImplementation(async () =>
      currentScenario.hasManagePermission ? { id: "manage-permission" } : null,
    );
    const persistedSkill = () => ({
      id: SKILL_ID,
      scope: currentScenario.scope,
      tenant_id: TENANT_ID,
      team_id: currentScenario.scope === "team" ? TEAM_ID : null,
      author_id: "historical-author",
      is_active: true,
      maintainer_grants: [],
    });
    prisma.skill.findUnique.mockImplementation(async () => persistedSkill());
    prisma.skill.findFirst.mockImplementation(
      async ({
        where,
      }: {
        where: { id?: string; is_active?: boolean };
      }) => {
        const skill = persistedSkill();
        return where.id === skill.id && where.is_active === skill.is_active
          ? { id: skill.id, is_active: skill.is_active }
          : null;
      },
    );
    prisma.skillMaintainerGrant.findFirst.mockImplementation(async () =>
      currentGrant?.revoked_at == null ? currentGrant : null,
    );
    prisma.skillMaintainerGrant.findUnique.mockImplementation(async () => currentGrant);
    prisma.skillMaintainerGrant.create.mockImplementation(async ({ data }: any) => {
      currentGrant = {
        id: "00000000-0000-0000-0000-000000000021",
        ...data,
        revoked_at: null,
      };
      return currentGrant;
    });
    prisma.skillMaintainerGrant.update.mockImplementation(async ({ data }: any) => {
      currentGrant = { ...currentGrant, ...data };
      return currentGrant;
    });
    prisma.skillMaintainerGrantAudit.create.mockResolvedValue({ id: "audit-1" });
    prisma.skill.update.mockImplementation(async ({ data }: any) => ({
      id: SKILL_ID,
      ...data,
    }));
  });

  afterAll(async () => {
    await app.close();
  });

  it.each(scenarios)("$label delegates grant authorization to the service", async (scenario) => {
    currentScenario = scenario;

    const response = await request(app.getHttpServer())
      .post(`/skills/${SKILL_ID}/maintainers`)
      .set("Authorization", "Bearer test-token")
      .set(teamHeader(currentScenario))
      .send({ user_id: TARGET_USER_ID });

    expect(response.status).toBe(scenario.expectedStatus);
    if (scenario.expectedStatus === 201) {
      expect(response.body).toMatchObject({ user_id: TARGET_USER_ID, granted_by: scenario.actorId });
    } else {
      expect(response.status).toBe(403);
      expect(response.body.message).toContain("permission");
    }
  });

  it("allows a persisted team owner to update without a module permission decorator", async () => {
    currentScenario = scenarios[0];

    const response = await request(app.getHttpServer())
      .patch(`/skills/${SKILL_ID}`)
      .set("Authorization", "Bearer test-token")
      .set(teamHeader(currentScenario))
      .send({ name: "Owner update" });

    expect(response.status).toBe(200);
    expect(prisma.skill.update).toHaveBeenCalled();
  });

  it("rejects a team member update in the service authorization layer", async () => {
    currentScenario = scenarios[4];

    const response = await request(app.getHttpServer())
      .patch(`/skills/${SKILL_ID}`)
      .set("Authorization", "Bearer test-token")
      .set(teamHeader(currentScenario))
      .send({ name: "Member update" });

    expect(response.status).toBe(403);
  });

  it("runs revoke through the same authenticated, service-authorized pipeline", async () => {
    currentScenario = scenarios[3];
    currentGrant = {
      id: "00000000-0000-0000-0000-000000000021",
      skill_id: SKILL_ID,
      user_id: TARGET_USER_ID,
      granted_by: actors.teamOwner,
      revoked_at: null,
    };

    const response = await request(app.getHttpServer())
      .delete(`/skills/${SKILL_ID}/maintainers/${TARGET_USER_ID}`)
      .set("Authorization", "Bearer test-token")
      .set(teamHeader(currentScenario));

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ user_id: TARGET_USER_ID, revoked_by: actors.manageOnly });
  });
});
