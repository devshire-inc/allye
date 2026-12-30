import { Test, TestingModule } from "@nestjs/testing";
import { readFileSync } from "node:fs";
import * as safeFetchModule from "../../../../common/security/safe-fetch.js";
import { join } from "node:path";
import {
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { SkillScope as PrismaSkillScope } from "@prisma/client";
import {
  SkillsService,
  ExportFormat,
} from "../../../../modules/skills/skills.service.js";
import { SkillsRepository } from "../../../../modules/skills/infrastructure/skills.repository.js";
import { SkillLifecycleRepository } from "../../../../modules/skills/infrastructure/skill-lifecycle.repository.js";
import { PermissionsService } from "../../../../access/permissions/permissions.service.js";
import { CanonicalSkillValidator } from "../../../../modules/skills/canonical-skill/canonical-skill.validator.js";
import {
  GovernanceAuthorizationError,
  GovernanceAuthorizationService,
} from "../../../../modules/skills/governance-authorization.service.js";
import {
  SkillLifecycleStatus,
  ReviewDecision,
  SkillBlockedError,
  SkillRevisionBlockedError,
  SkillSubmissionStatus,
} from "../../../../modules/skills/dto/lifecycle.dto.js";
import {
  SkillScope,
  InternalSkillScope,
  SkillCategoryEnum,
  CreateSkillDto,
  ForkSkillDto,
  ImportSkillDto,
  ImportFileSkillsDto,
  ImportFileItemDto,
  SkillOriginKind,
} from "../../../../modules/skills/dto/create-skill.dto.js";
import type { SkillCorrelationResponseDto } from "../../../../modules/skills/dto/skill-correlation.dto.js";

type MockSkill = {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  content: string;
  scope: PrismaSkillScope | string;
  author_id: string;
  tenant_id: string | null;
  team_id: string | null;
  category: string;
  is_active: boolean;
  created_at: Date;
  approved_revision?: Record<string, unknown> | null;
  [key: string]: unknown;
};

describe("SkillsService", () => {
  const submissionMatrix = JSON.parse(
    readFileSync(
      join(__dirname, "../../../fixtures/tema-2262-submission-matrix.json"),
      "utf8",
    ),
  ) as {
    tenantId: string;
    selectedTeamId: string;
    otherTeamId: string;
    skillId: string;
    revisionId: string;
    submissionId: string;
    releaseId: string;
    scope: "team";
    lifecycle: "in_review";
    submissionStatus: "pending";
    errorCodes: {
      forbidden: 403;
      notFound: 404;
      conflict: 409;
      unprocessable: 422;
    };
  };
  let service: SkillsService;
  let repository: Record<string, jest.Mock>;
  let permissions: { hasPermission: jest.Mock };
  let lifecycle: Record<string, jest.Mock>;

  const TEST_USER_ID = "test-user-id";
  const TEST_TENANT_ID = "test-tenant-id";
  const TEST_TEAM_ID = "test-team-id";
  const TEST_SKILL_ID = "skill-1";

  const createUserContext = (overrides: Record<string, unknown> = {}) => ({
    userId: TEST_USER_ID,
    tenantId: TEST_TENANT_ID,
    teamId: TEST_TEAM_ID,
    permissions: [],
    ...overrides,
  });

  const createMockSkill = (
    overrides: Record<string, unknown> = {},
  ): MockSkill => ({
    id: TEST_SKILL_ID,
    name: "Test Skill",
    slug: "test-skill",
    description: "A test skill",
    content: "# Test Content",
    scope: PrismaSkillScope.personal,
    author_id: TEST_USER_ID,
    tenant_id: TEST_TENANT_ID,
    team_id: TEST_TEAM_ID,
    category: "backend",
    is_active: true,
    created_at: new Date(),
    ...overrides,
  });

  const createForkDto = (overrides: Partial<ForkSkillDto> = {}): ForkSkillDto =>
    Object.assign(new ForkSkillDto(), {
      scope: InternalSkillScope.PERSONAL,
      source_release_id: "release-1",
      ...overrides,
    });

  const approvedReadFields = {
    approved_revision_id: "approved-revision",
    approved_revision: {
      id: "approved-revision",
      status: "approved",
      name: "Test Skill",
      description: "A test skill",
      content: "# Test Content",
    },
  };

  const createImportSkillDto = (
    overrides: Partial<ImportSkillDto> = {},
  ): ImportSkillDto =>
    Object.assign(new ImportSkillDto(), {
      url: "https://github.com/o/r/tree/main",
      paths: [],
      ...overrides,
    });

  const createImportFileDto = (
    files: Array<Partial<ImportFileItemDto>>,
  ): ImportFileSkillsDto =>
    Object.assign(new ImportFileSkillsDto(), {
      files: files.map((file) => Object.assign(new ImportFileItemDto(), file)),
    });

  beforeEach(async () => {
    repository = {
      list: jest.fn(),
      listMarketplace: jest.fn(),
      searchMarketplace: jest.fn(),
      get: jest.fn(),
      getLifecycleTransition: jest.fn().mockResolvedValue(null),
      create: jest.fn(),
      createMany: jest.fn(),
      update: jest.fn(),
      canDiscardDraft: jest.fn().mockResolvedValue(false),
      discardDraft: jest.fn(),
      trashLibraryItem: jest.fn(),
      fork: jest.fn(),
      install: jest.fn(),
      rateSkill: jest.fn(),
      getUserRating: jest.fn(),
      isSkillContainerOwner: jest.fn().mockResolvedValue(false),
    };
    lifecycle = {
      hasLifecycleArtifacts: jest.fn().mockResolvedValue(false),
      updateSkillWithDraft: jest.fn(),
      restoreRevision: jest.fn(),
      listRevisions: jest.fn().mockResolvedValue([]),
      getCanonicalArtifact: jest.fn().mockResolvedValue(null),
    };
    permissions = { hasPermission: jest.fn().mockResolvedValue(false) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SkillsService,
        { provide: SkillsRepository, useValue: repository },
        { provide: SkillLifecycleRepository, useValue: lifecycle },
        { provide: PermissionsService, useValue: permissions },
        CanonicalSkillValidator,
      ],
    }).compile();

    service = module.get<SkillsService>(SkillsService);
  });

  describe("existence oracle closed (ALY-223 BR-01, AC-01, AC-02)", () => {
    const PROBE_ID = "probe-skill-id-0001";
    const viewer = () => createUserContext();
    const unreadable = () =>
      createMockSkill({
        id: PROBE_ID,
        scope: PrismaSkillScope.personal,
        author_id: "someone-else",
      });
    const readableOrg = () =>
      createMockSkill({
        id: PROBE_ID,
        scope: PrismaSkillScope.organization,
        author_id: "someone-else",
        tenant_id: TEST_TENANT_ID,
      });

    type Probe = [string, (s: SkillsService) => Promise<unknown>];
    const probes: Probe[] = [
      ["assertSkillReadable", (s) => s.assertSkillReadable(PROBE_ID, viewer())],
      ["assertSkillsReadable", (s) => s.assertSkillsReadable([PROBE_ID], viewer())],
      ["listMaintainers", (s) => s.listMaintainers(PROBE_ID, viewer())],
      ["listMaintainerGrantAudits", (s) => s.listMaintainerGrantAudits(PROBE_ID, viewer())],
      ["grantMaintainer", (s) => s.grantMaintainer(PROBE_ID, viewer(), "target-user")],
      ["revokeMaintainer", (s) => s.revokeMaintainer(PROBE_ID, viewer(), "target-user")],
      [
        "fork",
        (s) =>
          s.fork(PROBE_ID, viewer(), createForkDto()),
      ],
      ["rate", (s) => s.rate(PROBE_ID, viewer(), 4)],
      ["getUserRating", (s) => s.getUserRating(PROBE_ID, viewer())],
      [
        "readCanonicalArtifact",
        (s) =>
          s.readCanonicalArtifact(viewer(), {
            skillId: PROBE_ID,
            releaseId: "r1",
            canonicalHash: "h1",
          }),
      ],
      [
        "resolveApprovedRelease(DISTRIBUTE)",
        (s) =>
          s.resolveApprovedRelease(viewer(), {
            skillId: PROBE_ID,
            releaseId: "r1",
          } as never),
      ],
      [
        "resolveApprovedRelease(INSTALL)",
        (s) =>
          s.resolveApprovedRelease(
            viewer(),
            { skillId: PROBE_ID, releaseId: "r1" } as never,
            "install" as never,
          ),
      ],
      ["update", (s) => s.update(PROBE_ID, viewer(), { name: "x" })],
      ["delete", (s) => s.delete(PROBE_ID, viewer())],
      ["trash", (s) => s.trash(PROBE_ID, viewer())],
      ["archive", (s) => s.archive(PROBE_ID, viewer(), { reason: "r" })],
      ["revoke", (s) => s.revoke(PROBE_ID, viewer(), { reason: "r" })],
      [
        "deprecateRevision",
        (s) => s.deprecateRevision(PROBE_ID, "rev-1", viewer(), { reason: "r" }),
      ],
      [
        "revokeRevision",
        (s) => s.revokeRevision(PROBE_ID, "rev-1", viewer(), { reason: "r" }),
      ],
      ["createRevision", (s) => s.createRevision(PROBE_ID, viewer(), { content: "# c" } as never)],
      ["publishRevision", (s) => s.publishRevision(PROBE_ID, viewer(), {} as never)],
      ["submitRevision", (s) => s.submitRevision(PROBE_ID, "rev-1", viewer())],
      [
        "submitForReview",
        (s) =>
          s.submitForReview(PROBE_ID, viewer(), {
            revisionId: "rev-1",
            scope: "organization",
            tenantId: TEST_TENANT_ID,
          } as never),
      ],
      ["reviewRevision", (s) => s.reviewRevision(PROBE_ID, "rev-1", viewer(), {} as never)],
      ["reopenRevision", (s) => s.reopenRevision(PROBE_ID, "rev-1", viewer())],
      ["restoreRevision", (s) => s.restoreRevision(PROBE_ID, "rev-1", viewer())],
      [
        "assertRollbackAllowed",
        (s) => s.assertRollbackAllowed(viewer(), PROBE_ID, "claude", "target"),
      ],
      ["assertCorrelationAccess", (s) => s.assertCorrelationAccess([PROBE_ID], viewer())],
      ["assertInstallAccess", (s) => s.assertInstallAccess(viewer(), PROBE_ID)],
      [
        "assertDistributionMutationAccess",
        (s) => s.assertDistributionMutationAccess(viewer(), PROBE_ID),
      ],
    ];

    beforeEach(() => {
      // Presence only: archive/revoke refuse to run without a governance service.
      (service as unknown as { governance: object }).governance = {};
      lifecycle.getRevision = jest
        .fn()
        .mockResolvedValue({ id: "rev-1", skill_id: PROBE_ID });
      lifecycle.getSubmissionById = jest
        .fn()
        .mockResolvedValue({ id: "sub-1", skill_id: PROBE_ID });
    });

    const capture = async (fn: () => Promise<unknown>) =>
      fn().then(
        () => {
          throw new Error("expected rejection");
        },
        (e: unknown) => e as NotFoundException,
      );

    it.each(probes)(
      "%s answers missing and unreadable ids with the identical 404 body and no id echo",
      async (_name, call) => {
        repository.get.mockResolvedValue(null);
        const missing = await capture(() => call(service));
        repository.get.mockResolvedValue(unreadable());
        const hidden = await capture(() => call(service));

        expect(missing).toBeInstanceOf(NotFoundException);
        expect(hidden).toBeInstanceOf(NotFoundException);
        expect(hidden.getStatus()).toBe(404);
        expect(hidden.getResponse()).toEqual(missing.getResponse());
        expect(JSON.stringify(hidden.getResponse())).not.toContain(PROBE_ID);
      },
    );

    it.each(probes)(
      "%s does the same number of lookups on the missing and the unreadable branch",
      async (_name, call) => {
        repository.get.mockClear();
        repository.get.mockResolvedValue(null);
        await capture(() => call(service));
        const missingCalls = repository.get.mock.calls.length;
        repository.get.mockClear();
        repository.get.mockResolvedValue(unreadable());
        await capture(() => call(service));
        expect(repository.get.mock.calls.length).toBe(missingCalls);
      },
    );

    it("decideSubmission answers a submission of an unreadable skill like a missing skill", async () => {
      (service as unknown as { governance: object }).governance = {};
      const input = { decision: "approve", comment: "ok" } as never;
      repository.get.mockResolvedValue(null);
      const missing = await capture(() =>
        service.decideSubmission("sub-1", viewer(), input),
      );
      repository.get.mockResolvedValue(unreadable());
      const hidden = await capture(() =>
        service.decideSubmission("sub-1", viewer(), input),
      );
      expect(hidden).toBeInstanceOf(NotFoundException);
      expect(hidden.getResponse()).toEqual(missing.getResponse());
    });

    it("keeps the DISTRIBUTE 409 envelope for a viewer without the right and names it", async () => {
      repository.get.mockResolvedValue(readableOrg());
      const denied = (await capture(() =>
        service.resolveApprovedRelease(viewer(), {
          skillId: PROBE_ID,
          releaseId: "r1",
        } as never),
      )) as unknown as ConflictException;
      expect(denied).toBeInstanceOf(ConflictException);
      const body = denied.getResponse() as { code: string; message: string };
      expect(body.code).toBe("DISTRIBUTION_NOT_AUTHORIZED");
      expect(body.message).toMatch(/permission|right|authoriz|maintain|admin/i);
      expect(body.message).not.toBe("Distribution authorization was denied");
    });

    it("rate and fork are not 404 once the caller can view the skill", async () => {
      repository.get.mockResolvedValue(readableOrg());
      repository.rateSkill.mockResolvedValue({ rating: 4 });
      await expect(service.rate(PROBE_ID, viewer(), 4)).resolves.toBeDefined();
      // No 403 exists after the view gate on rate; fork continues to the release check (409).
      await expect(
        service.fork(PROBE_ID, viewer(), createForkDto()),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it("assertSkillsReadable returns 404 when any id is missing or unreadable", async () => {
      repository.get
        .mockResolvedValueOnce(readableOrg())
        .mockResolvedValueOnce(unreadable());
      const mixed = await capture(() =>
        service.assertSkillsReadable([PROBE_ID, "second-id"], viewer()),
      );
      expect(mixed).toBeInstanceOf(NotFoundException);
      expect(mixed.getResponse()).toEqual(
        expect.objectContaining({ message: "Skill not found" }),
      );
    });

    it("listMaintainerGrantAudits names the missing right once the caller can view", async () => {
      repository.get.mockResolvedValue(readableOrg());
      const denied = await capture(() =>
        service.listMaintainerGrantAudits(PROBE_ID, viewer()),
      );
      expect(denied).toBeInstanceOf(ForbiddenException);
      expect(denied.message).toMatch(/manage maintainers/i);
    });

    it("grantMaintainer names the missing right once the caller can view", async () => {
      repository.get.mockResolvedValue(readableOrg());
      const denied = await capture(() =>
        service.grantMaintainer(PROBE_ID, viewer(), "target-user"),
      );
      expect(denied).toBeInstanceOf(ForbiddenException);
      expect(denied.message).toMatch(/manage maintainers/i);
    });
  });

  describe("list", () => {
    it("should delegate to repository.list", async () => {
      const skills = [createMockSkill()];
      repository.list.mockResolvedValue({
        data: skills,
        total: 1,
        limit: 10,
        offset: 0,
      });
      const user = createUserContext();
      const options = { limit: 10, offset: 0 };

      const result = await service.list(user, options);

      expect(result).toEqual({ data: skills, total: 1, limit: 10, offset: 0 });
      expect(repository.list).toHaveBeenCalledWith(
        user.userId,
        user.tenantId,
        [user.teamId],
        { ...options, officialOnly: true },
      );
    });

    it("projects latest workspace fields without changing official release selection", async () => {
      const approvedAt = new Date("2026-09-01T00:00:00.000Z");
      const parentAt = new Date("2026-08-01T00:00:00.000Z");
      const workspaceAt = new Date("2026-09-17T00:00:00.000Z");
      const approved = {
        id: "approved-1",
        status: SkillLifecycleStatus.APPROVED,
        name: "Published name",
        description: "Published description",
        content: "# Published",
        version: "1.0.0",
        category: "other",
        supported_agents: ["claude"],
        created_at: approvedAt,
        updated_at: approvedAt,
      };
      const workspace = {
        id: "draft-2",
        status: SkillLifecycleStatus.DRAFT,
        name: "Workspace name",
        description: "Workspace description",
        content: "# Workspace",
        version: "1.0.1",
        category: "frontend",
        supported_agents: ["codex"],
        created_at: workspaceAt,
        updated_at: workspaceAt,
      };
      repository.list.mockResolvedValue({
        data: [
          createMockSkill({
            version: "0.9.0",
            category: "backend",
            updated_at: parentAt,
            approved_revision_id: approved.id,
            approved_revision: approved,
            revisions: [workspace],
          }),
        ],
        total: 1,
        limit: 20,
        offset: 0,
      });

      const workspacePage = await service.list(createUserContext(), {
        limit: 20,
        offset: 0,
        officialOnly: false,
      });
      const officialPage = await service.list(createUserContext(), {
        limit: 20,
        offset: 0,
        officialOnly: true,
      });

      expect(workspacePage.data[0]).toEqual(
        expect.objectContaining({
          name: "Workspace name",
          content: "# Workspace",
          version: "1.0.1",
          category: "frontend",
          supported_agents: ["codex"],
          updated_at: workspaceAt,
          revision_id: "draft-2",
          approved_revision_id: "approved-1",
        }),
      );
      expect(officialPage.data[0]).toEqual(
        expect.objectContaining({
          name: "Published name",
          content: "# Published",
          version: "0.9.0",
          category: "backend",
          updated_at: parentAt,
          revision_id: "approved-1",
          approved_revision_id: "approved-1",
        }),
      );
    });

    it("returns a SkillPage with the authorized filtered total and pagination metadata", async () => {
      const skills = [
        createMockSkill({
          scope: PrismaSkillScope.personal,
          author_id: TEST_USER_ID,
        }),
      ];
      repository.list.mockResolvedValue({
        data: skills,
        total: 7,
        limit: 10,
        offset: 20,
      });

      const result = await service.searchAuthorizedSkills(createUserContext(), {
        limit: 10,
        offset: 20,
        query: "test",
      });

      expect(result).toEqual(
        expect.objectContaining({
          data: expect.arrayContaining([
            expect.objectContaining({ id: TEST_SKILL_ID }),
          ]),
          total: 7,
          limit: 10,
          offset: 20,
        }),
      );
      expect(repository.list).toHaveBeenCalledWith(
        TEST_USER_ID,
        TEST_TENANT_ID,
        [TEST_TEAM_ID],
        expect.objectContaining({ query: "test", officialOnly: true }),
      );
    });

    it("preserves homonymous skills as distinct scope and owner rows", async () => {
      const homonyms = [
        createMockSkill({
          id: "personal-deploy",
          name: "Deploy",
          scope: PrismaSkillScope.personal,
          author_id: TEST_USER_ID,
          tenant_id: null,
          team_id: null,
          maintainer_grants: [],
        }),
        createMockSkill({
          id: "team-deploy",
          name: "Deploy",
          scope: PrismaSkillScope.team,
          author_id: "team-author",
          team_id: "team-2",
          maintainer_grants: [],
        }),
      ];
      repository.list.mockResolvedValue({
        data: homonyms,
        total: 2,
        limit: 20,
        offset: 0,
      });

      const result = await service.searchAuthorizedSkills(
        createUserContext({
          authorizedTeamIds: [TEST_TEAM_ID, "team-2"],
        }),
        { limit: 20, offset: 0, query: "deploy" },
      );

      expect(result.data).toHaveLength(2);
      expect(
        result.data.map((skill) => [skill.id, skill.scope, skill.owner]),
      ).toEqual([
        ["personal-deploy", "personal", { type: "personal", id: TEST_USER_ID }],
        ["team-deploy", "team", { type: "team", id: "team-2" }],
      ]);
    });

    it("should use every authorized team instead of the active team membership projection", async () => {
      repository.list.mockResolvedValue({
        data: [],
        total: 0,
        limit: 20,
        offset: 0,
      });
      const user = createUserContext({
        teamIds: [TEST_TEAM_ID],
        authorizedTeamIds: [TEST_TEAM_ID, "team-2"],
      });

      await service.list(user, { limit: 20, offset: 0 });

      expect(repository.list).toHaveBeenCalledWith(
        user.userId,
        user.tenantId,
        [TEST_TEAM_ID, "team-2"],
        expect.objectContaining({ officialOnly: true }),
      );
    });

    it("should forward typed internal filters while retaining authorized teams", async () => {
      repository.list.mockResolvedValue({
        data: [],
        total: 0,
        limit: 20,
        offset: 0,
      });
      const user = createUserContext({
        teamIds: ["team-1"],
        authorizedTeamIds: ["team-1", "team-2"],
      });

      await service.list(user, {
        limit: 20,
        offset: 0,
        category: "backend",
        ownerId: "team-2",
        lifecycle: "approved",
        runtime: "claude",
      });

      expect(repository.list).toHaveBeenCalledWith(
        user.userId,
        user.tenantId,
        ["team-1", "team-2"],
        expect.objectContaining({
          category: "backend",
          ownerId: "team-2",
          lifecycle: "approved",
          runtime: "claude",
          officialOnly: true,
        }),
      );
    });

    it("should forward the team_id filter unchanged with every authorized team", async () => {
      repository.list.mockResolvedValue({
        data: [],
        total: 0,
        limit: 20,
        offset: 0,
      });
      const teamId = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
      const user = createUserContext({
        teamIds: ["team-1"],
        authorizedTeamIds: ["team-1", teamId],
      });

      await service.list(user, {
        limit: 20,
        offset: 0,
        ownerId: "team-1",
        teamId,
      });

      // The repository receives every authorized team and narrows the team
      // branch itself, so the count and the page share one visibility set.
      expect(repository.list).toHaveBeenCalledTimes(1);
      const [, , authorizedTeamIds, options] = repository.list.mock.calls[0];
      expect(authorizedTeamIds).toEqual(["team-1", teamId]);
      expect(options).toStrictEqual({
        limit: 20,
        offset: 0,
        ownerId: "team-1",
        teamId,
        officialOnly: true,
      });
    });

    it("should serialize current metadata for an approved library row", async () => {
      repository.list.mockResolvedValue({
        data: [
          createMockSkill({
            scope: PrismaSkillScope.team,
            tenant_id: TEST_TENANT_ID,
            team_id: TEST_TEAM_ID,
            version: "1.0",
            approved_revision_id: "revision-1",
            approved_revision: {
              id: "revision-1",
              status: "approved",
              name: "Approved name",
              description: "Approved description",
              content: "approved content",
              version: "2.0",
              supported_agents: ["claude"],
              origin_kind: "github",
              source_repo: "acme/skills",
              source_path: "SKILL.md",
              source_branch: "main",
              source_commit: "abc123",
              source_url: "https://github.com/acme/skills/blob/main/SKILL.md",
              imported_at: new Date("2026-02-01T00:00:00Z"),
              content_digest: "digest",
            },
            maintainer_grants: [
              {
                id: "grant-1",
                user_id: "maintainer-1",
                granted_by: TEST_USER_ID,
                created_at: new Date("2026-02-01T00:00:00Z"),
                user: {
                  id: "maintainer-1",
                  name: "Maintainer",
                  email: "maintainer@example.com",
                },
              },
            ],
          }),
        ],
        total: 1,
        limit: 20,
        offset: 0,
      });

      const {
        data: [result],
      } = await service.list(createUserContext(), { limit: 20, offset: 0 });

      expect(result).toEqual(
        expect.objectContaining({
          owner: { type: "team", id: TEST_TEAM_ID },
          maintainers: [
            expect.objectContaining({ id: "maintainer-1", name: "Maintainer" }),
          ],
          version: "1.0",
          approved_revision_id: "revision-1",
          lifecycle: expect.objectContaining({
            status: "approved",
            revisionId: "revision-1",
            isCurrent: true,
          }),
          release: expect.objectContaining({
            release_id: "revision-1",
            revisionId: "revision-1",
            version: "2.0",
            status: "approved",
          }),
          origin: expect.objectContaining({
            type: "github",
            repository: "acme/skills",
            path: "SKILL.md",
            commit: "abc123",
          }),
          supportedAgents: ["claude"],
          is_official: true,
        }),
      );
    });
  });

  describe("marketplace retirement", () => {
    it("rejects a legacy list scope before repository access with the stable API diagnostic", async () => {
      await expect(
        service.list(createUserContext(), {
          limit: 20,
          offset: 0,
          scope: "marketplace" as any,
        }),
      ).rejects.toMatchObject({
        status: 410,
        response: expect.objectContaining({
          code: "MARKETPLACE_RETIRED",
          message:
            "The public marketplace was retired; use the internal Skills library.",
        }),
      });
      expect(repository.list).not.toHaveBeenCalled();
      expect(repository.listMarketplace).not.toHaveBeenCalled();
      expect(repository.searchMarketplace).not.toHaveBeenCalled();
    });
  });

  describe("get", () => {
    it("should return skill when user can view (personal + owner)", async () => {
      const skill = createMockSkill({
        ...approvedReadFields,
        scope: PrismaSkillScope.personal,
        author_id: TEST_USER_ID,
      });
      repository.get.mockResolvedValue(skill);

      const result = await service.get(TEST_SKILL_ID, createUserContext());

      expect(result).toEqual(
        expect.objectContaining({
          id: TEST_SKILL_ID,
          approved_revision_id: "approved-revision",
        }),
      );
    });

    it("rejects a historical marketplace row with the stable retirement diagnostic", async () => {
      repository.get.mockResolvedValue(
        createMockSkill({
          ...approvedReadFields,
          scope: PrismaSkillScope.marketplace,
        }),
      );

      await expect(
        service.get(TEST_SKILL_ID, createUserContext()),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: "MARKETPLACE_RETIRED" }),
      });
    });

    it("should return skill when organization scope and same tenant", async () => {
      const skill = createMockSkill({
        ...approvedReadFields,
        scope: PrismaSkillScope.organization,
        tenant_id: TEST_TENANT_ID,
      });
      repository.get.mockResolvedValue(skill);

      const result = await service.get(TEST_SKILL_ID, createUserContext());

      expect(result).toEqual(
        expect.objectContaining({
          id: TEST_SKILL_ID,
          approved_revision_id: "approved-revision",
        }),
      );
    });

    it("should return skill when team scope and same team", async () => {
      const skill = createMockSkill({
        ...approvedReadFields,
        scope: PrismaSkillScope.team,
        team_id: TEST_TEAM_ID,
      });
      repository.get.mockResolvedValue(skill);

      const result = await service.get(TEST_SKILL_ID, createUserContext());

      expect(result).toEqual(
        expect.objectContaining({
          id: TEST_SKILL_ID,
          approved_revision_id: "approved-revision",
        }),
      );
    });

    it("should allow an approved skill from any authorized team", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.team,
        team_id: "team-2",
        approved_revision_id: "revision-1",
        approved_revision: { id: "revision-1", status: "approved" },
      });
      repository.get.mockResolvedValue(skill);
      const user = createUserContext({
        teamIds: [TEST_TEAM_ID],
        authorizedTeamIds: [TEST_TEAM_ID, "team-2"],
      });

      const result = await service.get(TEST_SKILL_ID, user);

      expect(result).toEqual(expect.objectContaining({ id: TEST_SKILL_ID }));
    });

    it("should expose canReadSkill as the server-side read policy", async () => {
      repository.get.mockResolvedValue(
        createMockSkill({
          scope: PrismaSkillScope.team,
          team_id: "other-team",
        }),
      );

      await expect(
        service.canReadSkill(TEST_SKILL_ID, createUserContext()),
      ).resolves.toBe(false);
    });

    it("returns an authorized personal draft with owner name and the complete capability contract", async () => {
      repository.canDiscardDraft.mockResolvedValue(true);
      const draft = {
        id: "revision-1",
        status: SkillLifecycleStatus.DRAFT,
        name: "Draft name",
        description: "Draft description",
        content: "# Draft",
        supported_agents: [],
      };
      repository.get.mockResolvedValue(
        createMockSkill({
          scope: PrismaSkillScope.personal,
          author_id: TEST_USER_ID,
          tenant_id: null,
          team_id: null,
          author: { id: TEST_USER_ID, name: "Draft Author" },
          approved_revision_id: null,
          approved_revision: null,
          revisions: [draft],
        }),
      );

      const result = await service.get(TEST_SKILL_ID, createUserContext());

      expect(result).toEqual(
        expect.objectContaining({
          id: TEST_SKILL_ID,
          name: "Draft name",
          lifecycle_status: SkillLifecycleStatus.DRAFT,
          release: null,
          owner: {
            type: "personal",
            id: TEST_USER_ID,
            name: "Draft Author",
          },
          capabilities: {
            edit: true,
            delete: true,
            trash: true,
            toggle: false,
            fork: false,
            decide: false,
            manageGrants: false,
            readLifecycleHistory: false,
            createRelease: true,
            publishRelease: false,
            deprecateRelease: false,
            revokeRelease: false,
            export: false,
            distribute: false,
            install: true,
            rollback: false,
          },
        }),
      );
      await expect(
        service.canReadSkill(TEST_SKILL_ID, createUserContext()),
      ).resolves.toBe(true);
    });

    it.each([
      [
        SkillLifecycleStatus.DEPRECATED,
        "deprecation_reason",
        "Superseded release",
        "SKILL_DEPRECATED",
      ],
      [
        SkillLifecycleStatus.REVOKED,
        "revocation_reason",
        "Compromised release",
        "SKILL_REVOKED",
      ],
    ])(
      "returns the typed canonical %s release block through authorized detail and export",
      async (status, reasonField, reason, code) => {
        const skill = createMockSkill({
          ...approvedReadFields,
          scope: PrismaSkillScope.team,
          approved_revision: {
            id: "blocked-revision",
            status,
            [reasonField]: reason,
          },
          approved_revision_id: "blocked-revision",
        });
        repository.get.mockResolvedValue(skill);

        for (const operation of [
          () => service.get(TEST_SKILL_ID, createUserContext()),
          () => service.export(TEST_SKILL_ID, "claude", createUserContext()),
        ]) {
          try {
            await operation();
            throw new Error("Expected blocked release");
          } catch (error) {
            expect(error).toBeInstanceOf(SkillRevisionBlockedError);
            expect(error).toMatchObject({
              revisionId: "blocked-revision",
              state: status,
              reason,
            });
            expect((error as SkillRevisionBlockedError).getResponse()).toEqual(
              expect.objectContaining({
                code,
                revisionId: "blocked-revision",
                state: status,
                reason,
              }),
            );
          }
        }
      },
    );

    it.each([
      [
        "unauthorized selected team",
        createUserContext({
          teamId: "other-team",
          authorizedTeamIds: ["other-team"],
        }),
      ],
      [
        "cross-tenant actor",
        createUserContext({
          tenantId: "other-tenant",
          authorizedTeamIds: [TEST_TEAM_ID],
        }),
      ],
    ])(
      "returns not found without blocked-release disclosure to an %s",
      async (_label, actor) => {
        const skill = createMockSkill({
          ...approvedReadFields,
          scope: PrismaSkillScope.team,
          approved_revision_id: "blocked-revision",
          approved_revision: {
            id: "blocked-revision",
            status: SkillLifecycleStatus.REVOKED,
            revocation_reason: "Compromised release",
          },
        });
        repository.get.mockResolvedValue(skill);

        for (const operation of [
          () => service.get(TEST_SKILL_ID, actor),
          () => service.export(TEST_SKILL_ID, "claude", actor),
        ]) {
          try {
            await operation();
            throw new Error("Expected non-disclosing not found");
          } catch (error) {
            expect(error).toBeInstanceOf(NotFoundException);
            expect(error).not.toHaveProperty("revisionId");
            expect(error).not.toHaveProperty("state");
            expect(error).not.toHaveProperty("reason");
          }
        }
      },
    );

    it("keeps the legacy skill-wide archived/revoked error distinct from revision-level blocks", async () => {
      const skill = createMockSkill({
        ...approvedReadFields,
        scope: PrismaSkillScope.team,
        is_active: false,
      });
      repository.get.mockResolvedValue(skill);
      repository.getLifecycleTransition.mockResolvedValue({
        skill_id: TEST_SKILL_ID,
        previous_state: "published",
        state: "revoked",
        actor_id: "admin-1",
        resource: `skills/${TEST_SKILL_ID}`,
        reason: "Legacy skill lifecycle revoke",
        timestamp: new Date("2026-09-01T12:00:00.000Z"),
      });

      await expect(
        service.get(TEST_SKILL_ID, createUserContext()),
      ).rejects.toBeInstanceOf(SkillBlockedError);
      await expect(
        service.get(TEST_SKILL_ID, createUserContext()),
      ).rejects.not.toBeInstanceOf(SkillRevisionBlockedError);
    });

    it("blocks inactive approved releases from official get and export", async () => {
      repository.get.mockResolvedValue(
        createMockSkill({
          ...approvedReadFields,
          scope: PrismaSkillScope.team,
          is_active: false,
        }),
      );

      await expect(
        service.get(TEST_SKILL_ID, createUserContext()),
      ).rejects.toThrow(NotFoundException);
      await expect(
        service.export(TEST_SKILL_ID, "claude", createUserContext()),
      ).rejects.toThrow(NotFoundException);
    });

    it("returns the stable revoked block and reason through both official get and export", async () => {
      const skill = createMockSkill({
        ...approvedReadFields,
        scope: PrismaSkillScope.team,
        is_active: false,
      });
      repository.get.mockResolvedValue(skill);
      repository.getLifecycleTransition.mockResolvedValue({
        skill_id: TEST_SKILL_ID,
        previous_state: "published",
        state: "revoked",
        actor_id: "admin-1",
        resource: `skills/${TEST_SKILL_ID}`,
        reason: "Compromised release",
        timestamp: new Date("2026-09-01T12:00:00.000Z"),
      });

      await expect(
        service.get(TEST_SKILL_ID, createUserContext()),
      ).rejects.toEqual(
        expect.objectContaining({
          code: "SKILL_REVOKED",
          state: "revoked",
          reason: "Compromised release",
        }),
      );
      await expect(
        service.export(TEST_SKILL_ID, "claude", createUserContext()),
      ).rejects.toBeInstanceOf(SkillBlockedError);
    });

    it("keeps mismatched or absent release pointers out of official export while allowing workspace detail", async () => {
      repository.get
        .mockResolvedValueOnce(
          createMockSkill({
            approved_revision: { id: "revision-1", status: "approved" },
          }),
        )
        .mockResolvedValueOnce(
          createMockSkill({
            approved_revision_id: "revision-2",
            approved_revision: { id: "revision-1", status: "approved" },
          }),
        )
        .mockResolvedValueOnce(createMockSkill());

      await expect(
        service.export(TEST_SKILL_ID, "claude", createUserContext()),
      ).rejects.toThrow(NotFoundException);
      await expect(
        service.export(TEST_SKILL_ID, "claude", createUserContext()),
      ).rejects.toThrow(NotFoundException);
      await expect(
        service.get(TEST_SKILL_ID, createUserContext()),
      ).resolves.toEqual(expect.objectContaining({ id: TEST_SKILL_ID }));
    });

    it("should throw NotFoundException when skill not found", async () => {
      repository.get.mockResolvedValue(null);

      await expect(
        service.get(TEST_SKILL_ID, createUserContext()),
      ).rejects.toThrow(NotFoundException);
    });

    it("should not reveal an existing personal skill to a non-owner", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.personal,
        author_id: "other-user",
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.get(TEST_SKILL_ID, createUserContext()),
      ).rejects.toThrow(NotFoundException);
    });

    it("should not reveal an existing organization skill to another tenant", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.organization,
        tenant_id: "other-tenant",
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.get(TEST_SKILL_ID, createUserContext()),
      ).rejects.toThrow(NotFoundException);
    });

    it("should not reveal an existing team skill to an unauthorized team member", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.team,
        team_id: "other-team",
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.get(TEST_SKILL_ID, createUserContext()),
      ).rejects.toThrow(NotFoundException);
    });

    it("should return the same not-found result for an unrecognized scope value", async () => {
      const skill = createMockSkill({
        scope: "custom_scope" as unknown as PrismaSkillScope,
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.get(TEST_SKILL_ID, createUserContext()),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe("create", () => {
    it("rejects an invalid full package before the repository can persist anything", async () => {
      const dto = {
        scope: InternalSkillScope.PERSONAL,
        name: "Invalid package",
        content: "legacy",
        category: SkillCategoryEnum.BACKEND,
        canonical_package: {
          contractVersion: "1.0",
          files: [{ path: "../escape.md", bytes: "bad" }],
        },
      } satisfies CreateSkillDto;
      await expect(service.create(createUserContext(), dto)).rejects.toThrow(
        UnprocessableEntityException,
      );
      expect(repository.create).not.toHaveBeenCalled();
    });

    it("should create a personal skill", async () => {
      const dto = {
        scope: InternalSkillScope.PERSONAL,
        name: "New",
        content: "x",
        category: SkillCategoryEnum.BACKEND,
      } satisfies CreateSkillDto;
      const skill = createMockSkill();
      repository.create.mockResolvedValue(skill);

      const result = await service.create(createUserContext(), dto);

      expect(result).toEqual(skill);
      expect(repository.create).toHaveBeenCalledWith(
        TEST_USER_ID,
        {
          scope: "personal",
          ownerId: TEST_USER_ID,
          tenantId: null,
          teamId: null,
        },
        dto,
        expect.any(Function),
      );
    });

    it("keeps canonical frontmatter content instead of wrapping it a second time", async () => {
      const content =
        '---\nname: canonical-skill\ndescription: "Canonical content"\n---\n\n# Body\n';
      const dto = {
        scope: InternalSkillScope.PERSONAL,
        name: "Canonical skill",
        description: "DTO description",
        content,
        category: SkillCategoryEnum.BACKEND,
      } satisfies CreateSkillDto;
      repository.create.mockResolvedValue(createMockSkill());

      await service.create(createUserContext(), dto);

      const persisted = repository.create.mock.calls[0][2] as CreateSkillDto;
      expect(persisted.content).toBe(content);
      expect(persisted.content.match(/^---$/gm)).toHaveLength(2);
    });

    it("normalizes CRLF in canonical frontmatter content without wrapping it", async () => {
      const dto = {
        scope: InternalSkillScope.PERSONAL,
        name: "Canonical crlf",
        content:
          '---\r\nname: canonical-crlf\r\ndescription: "Windows line endings"\r\n---\r\n\r\n# Body\r\n',
        category: SkillCategoryEnum.BACKEND,
      } satisfies CreateSkillDto;
      repository.create.mockResolvedValue(createMockSkill());

      await service.create(createUserContext(), dto);

      const persisted = repository.create.mock.calls[0][2] as CreateSkillDto;
      expect(persisted.content).toBe(
        '---\nname: canonical-crlf\ndescription: "Windows line endings"\n---\n\n# Body\n',
      );
    });

    it("still wraps frontmatter-like but invalid content as legacy payload", async () => {
      const content = "---\ntitle: No canonical fields\n---\n\n# Body\n";
      const dto = {
        scope: InternalSkillScope.PERSONAL,
        name: "Legacy header",
        description: "Legacy description",
        content,
        category: SkillCategoryEnum.BACKEND,
      } satisfies CreateSkillDto;
      repository.create.mockResolvedValue(createMockSkill());

      await service.create(createUserContext(), dto);

      const persisted = repository.create.mock.calls[0][2] as CreateSkillDto;
      expect(persisted.content.startsWith("---\nname: legacy-header\n")).toBe(
        true,
      );
      expect(persisted.content).toContain(content);
      expect(persisted.content.match(/^---$/gm)).toHaveLength(4);
    });

    it("rejects caller-selected legacy marketplace provenance", async () => {
      const dto = {
        scope: InternalSkillScope.PERSONAL,
        name: "Forged provenance",
        content: "# Skill",
        category: SkillCategoryEnum.BACKEND,
        origin_kind: SkillOriginKind.LEGACY_MARKETPLACE,
      } satisfies CreateSkillDto;

      await expect(service.create(createUserContext(), dto)).rejects.toThrow(
        BadRequestException,
      );
      expect(repository.create).not.toHaveBeenCalled();
    });

    it("rejects legacy marketplace provenance on update", async () => {
      await expect(
        service.update(TEST_SKILL_ID, createUserContext(), {
          origin_kind: SkillOriginKind.LEGACY_MARKETPLACE,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(repository.get).not.toHaveBeenCalled();
    });

    it("should throw BadRequestException for org scope without tenant", async () => {
      const dto = {
        scope: InternalSkillScope.ORGANIZATION,
        name: "X",
        content: "x",
        category: SkillCategoryEnum.BACKEND,
      } satisfies CreateSkillDto;
      const user = createUserContext({ tenantId: null });

      await expect(service.create(user, dto)).rejects.toThrow(
        BadRequestException,
      );
    });

    it("should throw BadRequestException for team scope without team", async () => {
      const dto = {
        scope: InternalSkillScope.TEAM,
        name: "X",
        content: "x",
        category: SkillCategoryEnum.BACKEND,
      } satisfies CreateSkillDto;
      const user = createUserContext({ teamId: null });

      await expect(service.create(user, dto)).rejects.toThrow(
        BadRequestException,
      );
    });

    it("rejects a shared team create for a member without manage authority", async () => {
      const dto = {
        scope: InternalSkillScope.TEAM,
        name: "Member cannot create",
        content: "x",
        category: SkillCategoryEnum.BACKEND,
      } satisfies CreateSkillDto;

      await expect(service.create(createUserContext(), dto)).rejects.toThrow(
        ForbiddenException,
      );
      expect(repository.create).not.toHaveBeenCalled();
    });

    it("persists the resolver target rather than a stale actor team field", async () => {
      const dto = {
        scope: InternalSkillScope.TEAM,
        name: "Selected",
        content: "x",
        category: SkillCategoryEnum.BACKEND,
      } satisfies CreateSkillDto;
      repository.create.mockResolvedValue(
        createMockSkill({ scope: PrismaSkillScope.team }),
      );
      repository.isSkillContainerOwner.mockResolvedValue(true);
      const user = createUserContext({
        teamId: "stale-team",
        activeTeamId: TEST_TEAM_ID,
        teamIds: [TEST_TEAM_ID],
      });

      await service.create(user, dto);

      expect(repository.create).toHaveBeenCalledWith(
        TEST_USER_ID,
        {
          scope: "team",
          ownerId: TEST_TEAM_ID,
          tenantId: TEST_TENANT_ID,
          teamId: TEST_TEAM_ID,
        },
        dto,
        expect.any(Function),
      );
    });

    it("should create an organization-scoped skill when user has tenantId", async () => {
      const dto = {
        scope: InternalSkillScope.ORGANIZATION,
        name: "Org skill",
        content: "x",
        category: SkillCategoryEnum.BACKEND,
      };
      const created = createMockSkill({ scope: PrismaSkillScope.organization });
      repository.create.mockResolvedValue(created);
      repository.isSkillContainerOwner.mockResolvedValue(true);

      const result = await service.create(createUserContext(), dto);

      expect(result).toEqual(created);
      expect(repository.create).toHaveBeenCalledWith(
        TEST_USER_ID,
        {
          scope: "organization",
          ownerId: TEST_TENANT_ID,
          tenantId: TEST_TENANT_ID,
          teamId: null,
        },
        dto,
        expect.any(Function),
      );
    });
  });

  describe("plan limit (ALY-342)", () => {
    const file = (n: number) => ({ path: `${n}.md`, content: `# Skill ${n}` });
    const personal = { scope: InternalSkillScope.PERSONAL, name: "S", content: "# S", category: SkillCategoryEnum.OTHER };

    it("AC-08: refuses every way to create a skill without a current organization", async () => {
      const user = createUserContext({ tenantId: null, teamId: null });
      repository.get.mockResolvedValue(createMockSkill({ approved_revision_id: "release-1", approved_revision: { id: "release-1", status: "approved" } }));
      const fetchSpy = jest.spyOn(global, "fetch");

      for (const attempt of [
        () => service.create(user, personal as CreateSkillDto),
        () => service.fork(TEST_SKILL_ID, user, createForkDto()),
        () => service.importFromFile(user, { files: [file(1)] } as never),
        () => service.importFromGithub(user, { url: "https://github.com/o/r", paths: ["a.md"] } as never),
      ]) {
        await expect(attempt()).rejects.toThrow("A current organization is required to create a skill");
      }
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(repository.create).not.toHaveBeenCalled();
      expect(repository.fork).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    });
  });

  describe("canonical file import gates", () => {
    it("rejects an invalid package before createMany persistence", async () => {
      const dto = createImportFileDto([
        {
          path: "SKILL.md",
          content: "# ignored",
          canonical_package: {
            contractVersion: "1.0",
            files: [
              {
                path: "SKILL.md",
                bytes: "---\\nname: Bad Name\\ndescription: x\\n---",
              },
            ],
          },
        },
      ]);
      await expect(
        service.importFromFile(createUserContext(), dto),
      ).rejects.toThrow(UnprocessableEntityException);
      expect(repository.create).not.toHaveBeenCalled();
      expect(repository.createMany).not.toHaveBeenCalled();
    });
  });

  describe("update", () => {
    it("should update when user is author", async () => {
      const skill = createMockSkill({ author_id: TEST_USER_ID });
      repository.get.mockResolvedValue(skill);
      repository.update.mockResolvedValue({ ...skill, name: "Updated" });

      const result = await service.update(TEST_SKILL_ID, createUserContext(), {
        name: "Updated",
      });

      expect(result.name).toBe("Updated");
      expect(repository.update).toHaveBeenCalledWith(TEST_SKILL_ID, {
        name: "Updated",
      });
    });

    it("persists a draft edit as one hydrated new revision", async () => {
      const skill = createMockSkill({
        approved_revision_id: null,
        approved_revision: null,
        revisions: [
          {
            id: "revision-1",
            status: SkillLifecycleStatus.DRAFT,
            name: "Original",
            description: "Original description",
            content: "# Original",
          },
        ],
      });
      const hydrated = createMockSkill({
        approved_revision_id: null,
        approved_revision: null,
        revisions: [
          {
            id: "revision-2",
            status: SkillLifecycleStatus.DRAFT,
            name: "Updated",
            description: "Updated description",
            content: "# Original",
          },
        ],
      });
      repository.get
        .mockResolvedValueOnce(skill)
        .mockResolvedValueOnce(hydrated);
      lifecycle.hasLifecycleArtifacts.mockResolvedValue(true);
      lifecycle.updateSkillWithDraft.mockResolvedValue({
        id: "revision-2",
        status: SkillLifecycleStatus.DRAFT,
      });
      lifecycle.listRevisions.mockResolvedValue([
        { id: "revision-2", content_digest: "digest-2" },
      ]);

      const result = await service.update(
        TEST_SKILL_ID,
        createUserContext(),
        { name: "Updated", description: "Updated description" },
      );

      expect(result).toEqual(
        expect.objectContaining({
          name: "Updated",
          description: "Updated description",
          revision_id: "revision-2",
          lifecycle_status: SkillLifecycleStatus.DRAFT,
        }),
      );
    });

    it("returns retirement for marketplace update before authorization or mutation", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.marketplace,
        author_id: TEST_USER_ID,
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.update(TEST_SKILL_ID, createUserContext(), { name: "X" }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: "MARKETPLACE_RETIRED" }),
      });
      expect(repository.update).not.toHaveBeenCalled();
    });

    it("should not allow organization membership to edit without an explicit maintainer grant", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.organization,
        author_id: "other-user",
        tenant_id: TEST_TENANT_ID,
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.update(TEST_SKILL_ID, createUserContext(), { name: "X" }),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should throw NotFoundException when skill not found", async () => {
      repository.get.mockResolvedValue(null);

      await expect(
        service.update(TEST_SKILL_ID, createUserContext(), { name: "X" }),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw ForbiddenException when personal skill and not author", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.personal,
        author_id: "other",
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.update(TEST_SKILL_ID, createUserContext(), { name: "X" }),
      ).rejects.toThrow(NotFoundException);
    });

    it("returns retirement instead of author authorization for marketplace update", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.marketplace,
        author_id: "other",
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.update(TEST_SKILL_ID, createUserContext(), { name: "X" }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: "MARKETPLACE_RETIRED" }),
      });
    });

    it("should throw ForbiddenException when org skill, not author, different tenant", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.organization,
        author_id: "other",
        tenant_id: "other-tenant",
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.update(TEST_SKILL_ID, createUserContext(), { name: "X" }),
      ).rejects.toThrow(NotFoundException);
    });

    it("should require selected team before checking edit authorization", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.team,
        author_id: "other",
        team_id: "other-team",
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.update(TEST_SKILL_ID, createUserContext({ authorizedTeamIds: [TEST_TEAM_ID, "other-team"] }), { name: "X" }),
      ).rejects.toThrow(BadRequestException);
    });

    it("should throw ForbiddenException for unrecognized scope on update (non-author)", async () => {
      const skill = createMockSkill({
        scope: "legacy_custom",
        author_id: "other",
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.update(TEST_SKILL_ID, createUserContext(), { name: "X" }),
      ).rejects.toThrow(NotFoundException);
    });

    it("should not allow team membership to edit without an explicit maintainer grant", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.team,
        author_id: "other",
        team_id: TEST_TEAM_ID,
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.update(TEST_SKILL_ID, createUserContext(), { name: "X" }),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe("restoreRevision", () => {
    it("returns the hydrated latest workspace resource while preserving the approved pointer", async () => {
      const approved = {
        id: "approved-1",
        status: SkillLifecycleStatus.APPROVED,
        name: "Published",
        description: "Published description",
        content: "# Published",
        version: "1.0.0",
        category: "other",
      };
      const initial = createMockSkill({
        approved_revision_id: "approved-1",
        approved_revision: approved,
        revisions: [approved],
      });
      const restoredAt = new Date("2026-09-17T12:00:00.000Z");
      const restored = {
        id: "restored-3",
        status: SkillLifecycleStatus.DRAFT,
        name: "Historical",
        description: "Restored description",
        content: "# Restored",
        version: "1.0.2",
        category: "frontend",
        supported_agents: ["claude"],
        created_at: restoredAt,
        updated_at: restoredAt,
      };
      const hydrated = createMockSkill({
        approved_revision_id: "approved-1",
        approved_revision: approved,
        revisions: [restored],
      });
      repository.get
        .mockResolvedValueOnce(initial)
        .mockResolvedValueOnce(hydrated);
      lifecycle.restoreRevision.mockResolvedValue(restored);

      const result = await service.restoreRevision(
        TEST_SKILL_ID,
        "historical-1",
        createUserContext(),
      );

      expect(lifecycle.restoreRevision).toHaveBeenCalledWith(
        TEST_SKILL_ID,
        "historical-1",
        TEST_USER_ID,
      );
      expect(result).toEqual(
        expect.objectContaining({
          name: "Historical",
          content: "# Restored",
          version: "1.0.2",
          category: "frontend",
          updated_at: restoredAt,
          revision_id: "restored-3",
          approved_revision_id: "approved-1",
          capabilities: expect.objectContaining({
            edit: true,
            trash: true,
          }),
        }),
      );
    });

    it("maps a cross-skill source revision to not found without returning stale content", async () => {
      repository.get.mockResolvedValue(createMockSkill());
      lifecycle.restoreRevision.mockRejectedValue(
        new Error("Revision not found"),
      );

      await expect(
        service.restoreRevision(
          TEST_SKILL_ID,
          "other-skill-revision",
          createUserContext(),
        ),
      ).rejects.toThrow(NotFoundException);
      expect(repository.get).toHaveBeenCalledTimes(1);
    });
  });

  describe("delete", () => {
    it("soft-discards an eligible draft so detail and list no longer expose it", async () => {
      const revisions = [
        { id: "revision-1", status: SkillLifecycleStatus.DRAFT },
      ];
      const skill = createMockSkill({
        author_id: TEST_USER_ID,
        approved_revision_id: null,
        approved_revision: null,
        revisions,
      });
      repository.get.mockImplementation(() => Promise.resolve(skill));
      repository.list.mockImplementation(
        (
          _userId: string,
          _tenantId: string | null,
          _teamIds: string[],
          options: { limit: number; offset: number },
        ) =>
          Promise.resolve({
            data: skill.is_active ? [skill] : [],
            total: skill.is_active ? 1 : 0,
            limit: options.limit,
            offset: options.offset,
          }),
      );
      repository.discardDraft.mockImplementation(() => {
        skill.is_active = false;
        return Promise.resolve({ id: skill.id, is_active: false });
      });

      await expect(
        service.list(createUserContext(), {
          limit: 20,
          offset: 0,
          officialOnly: false,
        }),
      ).resolves.toEqual(expect.objectContaining({ total: 1 }));
      await expect(
        service.delete(TEST_SKILL_ID, createUserContext()),
      ).resolves.toEqual({ id: TEST_SKILL_ID, is_active: false });
      await expect(
        service.update(TEST_SKILL_ID, createUserContext(), {
          name: "Must stay discarded",
        }),
      ).rejects.toThrow(ConflictException);
      expect(revisions).toHaveLength(1);
      expect(lifecycle.updateSkillWithDraft).not.toHaveBeenCalled();
      await expect(
        service.get(TEST_SKILL_ID, createUserContext()),
      ).rejects.toThrow(NotFoundException);
      await expect(
        service.canReadSkill(TEST_SKILL_ID, createUserContext()),
      ).resolves.toBe(false);
      await expect(
        service.list(createUserContext(), {
          limit: 20,
          offset: 0,
          officialOnly: false,
        }),
      ).resolves.toEqual(expect.objectContaining({ data: [], total: 0 }));
    });

    it("retains content once governed history exists", async () => {
      const skill = createMockSkill({ author_id: TEST_USER_ID });
      repository.get.mockResolvedValue(skill);
      repository.discardDraft.mockRejectedValue(
        new ConflictException(
          "Skills with approved, submitted, distributed, or grant-audited history are retained",
        ),
      );

      await expect(
        service.delete(TEST_SKILL_ID, createUserContext()),
      ).rejects.toThrow(ConflictException);
    });

    it("should throw NotFoundException when skill not found", async () => {
      repository.get.mockResolvedValue(null);

      await expect(
        service.delete(TEST_SKILL_ID, createUserContext()),
      ).rejects.toThrow(NotFoundException);
    });

    it("returns retirement for marketplace deletion before authorization or mutation", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.marketplace,
        author_id: TEST_USER_ID,
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.delete(TEST_SKILL_ID, createUserContext()),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: "MARKETPLACE_RETIRED" }),
      });
      expect(repository.discardDraft).not.toHaveBeenCalled();
    });

    it("should throw ForbiddenException when not author and personal skill", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.personal,
        author_id: "other",
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.delete(TEST_SKILL_ID, createUserContext()),
      ).rejects.toThrow(NotFoundException);
    });

    it("returns retirement instead of author authorization for marketplace deletion", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.marketplace,
        author_id: "other",
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.delete(TEST_SKILL_ID, createUserContext()),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: "MARKETPLACE_RETIRED" }),
      });
    });

    it("should not allow team membership to delete without an explicit maintainer grant", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.team,
        author_id: "other",
        team_id: TEST_TEAM_ID,
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.delete(TEST_SKILL_ID, createUserContext()),
      ).rejects.toThrow(ForbiddenException);
    });

    it("rejects an active editor grant from hard-deleting a shared skill without mutation", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.team,
        author_id: "historical-author",
        tenant_id: TEST_TENANT_ID,
        team_id: TEST_TEAM_ID,
        maintainer_grants: [{ user_id: TEST_USER_ID, revoked_at: null }],
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.delete(TEST_SKILL_ID, createUserContext()),
      ).rejects.toThrow(ForbiddenException);
      expect(repository.discardDraft).not.toHaveBeenCalled();
    });

    it("should require selected team before checking delete authorization", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.team,
        author_id: "other",
        team_id: "other-team",
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.delete(TEST_SKILL_ID, createUserContext({ authorizedTeamIds: [TEST_TEAM_ID, "other-team"] })),
      ).rejects.toThrow(BadRequestException);
    });

    it("should not allow organization membership to delete without an explicit maintainer grant", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.organization,
        author_id: "other",
        tenant_id: TEST_TENANT_ID,
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.delete(TEST_SKILL_ID, createUserContext()),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should throw ForbiddenException when organization skill and different tenant (non-author)", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.organization,
        author_id: "other",
        tenant_id: "other-tenant",
      });
      repository.get.mockResolvedValue(skill);

      await expect(
        service.delete(TEST_SKILL_ID, createUserContext()),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe("trash", () => {
    it("uses delete authorization to hide a governed skill without legacy discard rules", async () => {
      const skill = createMockSkill({
        approved_revision_id: "approved-1",
        approved_revision: {
          id: "approved-1",
          status: SkillLifecycleStatus.APPROVED,
        },
        revisions: [
          { id: "draft-2", status: SkillLifecycleStatus.DRAFT },
          { id: "approved-1", status: SkillLifecycleStatus.APPROVED },
        ],
      });
      repository.get.mockResolvedValue(skill);
      repository.trashLibraryItem.mockImplementation(() => {
        skill.is_active = false;
        return Promise.resolve({
          id: TEST_SKILL_ID,
          is_active: false,
        });
      });

      await expect(
        service.trash(TEST_SKILL_ID, createUserContext()),
      ).resolves.toEqual({ id: TEST_SKILL_ID, is_active: false });
      expect(repository.trashLibraryItem).toHaveBeenCalledWith(
        TEST_SKILL_ID,
        TEST_USER_ID,
        expect.objectContaining({
          tenantId: TEST_TENANT_ID,
          scope: "personal",
          ownerId: TEST_USER_ID,
        }),
      );
      expect(repository.discardDraft).not.toHaveBeenCalled();
      await expect(
        service.update(TEST_SKILL_ID, createUserContext(), {
          name: "Must remain trashed",
        }),
      ).rejects.toThrow(ConflictException);
      await expect(
        service.resolveApprovedRelease(createUserContext(), {
          skillId: TEST_SKILL_ID,
          releaseId: "approved-1",
          runtime: "codex",
          runtimeVersion: "1.0.0",
          allowExperimental: false,
          target: "workspace:/repo",
          idempotencyKey: "request-1",
        }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: "DISTRIBUTION_NOT_AUTHORIZED",
        }),
      });
      expect(lifecycle.updateSkillWithDraft).not.toHaveBeenCalled();
    });

    it("denies an outsider before the trash transaction", async () => {
      repository.get.mockResolvedValue(
        createMockSkill({ author_id: "other-user" }),
      );

      await expect(
        service.trash(TEST_SKILL_ID, createUserContext()),
      ).rejects.toThrow(NotFoundException);
      expect(repository.trashLibraryItem).not.toHaveBeenCalled();
    });
  });

  describe("fork", () => {
    it("requires an explicit source release before any fork creation", async () => {
      repository.get.mockResolvedValue(
        createMockSkill({
          scope: PrismaSkillScope.personal,
          author_id: TEST_USER_ID,
          tenant_id: null,
          team_id: null,
          approved_revision_id: "release-1",
          approved_revision: { id: "release-1", status: "approved" },
        }),
      );

      await expect(
        service.fork(
          TEST_SKILL_ID,
          createUserContext(),
          createForkDto({ source_release_id: undefined }),
        ),
      ).rejects.toThrow(BadRequestException);
      expect(repository.fork).not.toHaveBeenCalled();
    });

    it("rejects a source release that is not the authorized current approved revision", async () => {
      repository.get.mockResolvedValue(
        createMockSkill({
          scope: PrismaSkillScope.personal,
          author_id: TEST_USER_ID,
          tenant_id: null,
          team_id: null,
          approved_revision_id: "release-1",
          approved_revision: { id: "release-1", status: "approved" },
        }),
      );

      await expect(
        service.fork(
          TEST_SKILL_ID,
          createUserContext(),
          createForkDto({ source_release_id: "release-2" }),
        ),
      ).rejects.toThrow(ConflictException);
      expect(repository.fork).not.toHaveBeenCalled();
    });

    it.each(["draft", "in_review", "rejected"])(
      "rejects a source revision with lifecycle %s before creation",
      async (status) => {
        repository.get.mockResolvedValue(
          createMockSkill({
            scope: PrismaSkillScope.personal,
            author_id: TEST_USER_ID,
            tenant_id: null,
            team_id: null,
            approved_revision_id: "release-1",
            approved_revision: { id: "release-1", status },
          }),
        );

        await expect(
          service.fork(
            TEST_SKILL_ID,
            createUserContext(),
            createForkDto({ source_release_id: "release-1" }),
          ),
        ).rejects.toThrow(ConflictException);
        expect(repository.fork).not.toHaveBeenCalled();
      },
    );

    // The current schema represents archived/revoked source availability with
    // is_active=false; those labels are not SkillRevisionStatus enum values.
    it.each(["archived", "revoked"])(
      "rejects an inactive source represented as %s before creation",
      async (state) => {
        repository.get.mockResolvedValue(
          createMockSkill({
            scope: PrismaSkillScope.personal,
            author_id: TEST_USER_ID,
            tenant_id: null,
            is_active: false,
            approved_revision_id: "release-1",
            approved_revision: { id: "release-1", status: "approved" },
          }),
        );

        await expect(
          service.fork(
            TEST_SKILL_ID,
            createUserContext(),
            createForkDto({ source_release_id: "release-1" }),
          ),
        ).rejects.toThrow(ConflictException);
        expect(repository.fork).not.toHaveBeenCalled();
        expect(state).toMatch(/archived|revoked/);
      },
    );

    it("allows an authorized reader to fork a current active shared release without an editor grant", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.team,
        team_id: TEST_TEAM_ID,
        author_id: "historical-author",
        maintainer_grants: [],
        approved_revision_id: "release-1",
        approved_revision: { id: "release-1", status: "approved" },
      });
      const forked = createMockSkill({
        id: "forked-1",
        scope: PrismaSkillScope.personal,
        tenant_id: null,
        team_id: null,
        author_id: TEST_USER_ID,
        forked_from_revision_id: "release-1",
        approved_revision_id: null,
        approved_revision: null,
        revisions: [{ id: "draft-1", status: "draft" }],
      });
      repository.get.mockResolvedValueOnce(skill).mockResolvedValueOnce(forked);
      repository.fork.mockResolvedValue(forked);

      await expect(
        service.fork(TEST_SKILL_ID, createUserContext(), {
          scope: InternalSkillScope.PERSONAL,
          source_release_id: "release-1",
        }),
      ).resolves.toMatchObject({ id: "forked-1" });
      expect(repository.fork).toHaveBeenCalledWith(
        TEST_SKILL_ID,
        TEST_USER_ID,
        {
          scope: "personal",
          ownerId: TEST_USER_ID,
          tenantId: null,
          teamId: null,
        },
        expect.objectContaining({ source_release_id: "release-1" }),
        expect.any(Function),
      );
    });

    it("does not use an editor grant as the source of shared-release fork authority", async () => {
      const skill = createMockSkill({
        scope: PrismaSkillScope.team,
        team_id: TEST_TEAM_ID,
        author_id: "historical-author",
        maintainer_grants: [{ user_id: TEST_USER_ID, revoked_at: null }],
        approved_revision_id: "release-1",
        approved_revision: { id: "release-1", status: "approved" },
      });
      const forked = createMockSkill({
        id: "forked-1",
        scope: PrismaSkillScope.personal,
        tenant_id: null,
        team_id: null,
        author_id: TEST_USER_ID,
        forked_from_revision_id: "release-1",
        approved_revision_id: null,
        approved_revision: null,
        revisions: [{ id: "draft-1", status: "draft" }],
      });
      repository.get.mockResolvedValueOnce(skill).mockResolvedValueOnce(forked);
      repository.fork.mockResolvedValue(forked);

      await expect(
        service.fork(TEST_SKILL_ID, createUserContext(), {
          scope: InternalSkillScope.PERSONAL,
          source_release_id: "release-1",
        }),
      ).resolves.toMatchObject({ id: "forked-1" });
    });

    it("should fork the exact approved release and expose the pin", async () => {
      const source = createMockSkill({
        scope: PrismaSkillScope.personal,
        author_id: TEST_USER_ID,
        tenant_id: null,
        team_id: null,
        approved_revision_id: "release-1",
        approved_revision: {
          id: "release-1",
          status: "approved",
          version: "2.1.0",
          content_digest: "release-digest",
        },
      });
      const forked = createMockSkill({
        id: "forked-1",
        scope: PrismaSkillScope.personal,
        author_id: TEST_USER_ID,
        tenant_id: null,
        team_id: null,
        forked_from_id: TEST_SKILL_ID,
        forked_from_revision_id: "release-1",
        forked_from: {
          id: TEST_SKILL_ID,
          scope: PrismaSkillScope.personal,
          tenant_id: null,
          team_id: null,
          author_id: TEST_USER_ID,
        },
        forked_from_revision: {
          id: "release-1",
          version: "2.1.0",
          content_digest: "release-digest",
        },
        approved_revision_id: null,
        approved_revision: null,
        revisions: [{ id: "fork-draft", status: "draft" }],
      });
      repository.get
        .mockResolvedValueOnce(source)
        .mockResolvedValueOnce(forked);
      repository.fork.mockResolvedValue(forked);

      const dto = createForkDto({ source_release_id: "release-1" });
      const result = await service.fork(
        TEST_SKILL_ID,
        createUserContext(),
        dto,
      );

      expect(result).toEqual(
        expect.objectContaining({
          id: "forked-1",
          forked_from_revision_id: "release-1",
          forkedFrom: expect.objectContaining({ id: TEST_SKILL_ID }),
          sourceRelease: {
            id: "release-1",
            version: "2.1.0",
            contentDigest: "release-digest",
          },
          lifecycle_status: "draft",
        }),
      );
      expect(repository.fork).toHaveBeenCalledWith(
        TEST_SKILL_ID,
        TEST_USER_ID,
        {
          scope: "personal",
          ownerId: TEST_USER_ID,
          tenantId: null,
          teamId: null,
        },
        dto,
        expect.any(Function),
      );
    });

    it("editing a fork creates a hydrated draft revision without changing its source release pin", async () => {
      const source = createMockSkill({
        id: TEST_SKILL_ID,
        scope: PrismaSkillScope.team,
        team_id: TEST_TEAM_ID,
        author_id: "source-author",
        content: "# Original content",
        approved_revision_id: "release-1",
        approved_revision: {
          id: "release-1",
          status: "approved",
          version: "2.1.0",
          content: "# Original content",
          content_digest: "source-digest",
        },
      });
      const sourceRelease = {
        id: "release-1",
        version: "2.1.0",
        content_digest: "source-digest",
      };
      const fork = createMockSkill({
        id: "forked-1",
        scope: PrismaSkillScope.personal,
        tenant_id: null,
        team_id: null,
        author_id: TEST_USER_ID,
        content: "# Original content",
        forked_from_id: TEST_SKILL_ID,
        forked_from_revision_id: "release-1",
        forked_from_revision: sourceRelease,
        approved_revision_id: null,
        approved_revision: null,
        revisions: [
          {
            id: "fork-draft",
            status: SkillLifecycleStatus.DRAFT,
            content: "# Original content",
          },
        ],
      });
      const hydratedFork = {
        ...fork,
        revisions: [
          {
            id: "fork-draft-2",
            status: SkillLifecycleStatus.DRAFT,
            name: fork.name,
            description: fork.description,
            content: "# Edited fork",
          },
        ],
      };
      repository.get
        .mockResolvedValueOnce(fork)
        .mockResolvedValueOnce(hydratedFork);
      lifecycle.hasLifecycleArtifacts.mockResolvedValue(true);
      lifecycle.updateSkillWithDraft.mockResolvedValue({
        id: "fork-draft-2",
        status: SkillLifecycleStatus.DRAFT,
      });
      lifecycle.listRevisions.mockResolvedValue([
        { id: "fork-draft-2", content_digest: "edited-digest" },
      ]);

      await expect(
        service.update("forked-1", createUserContext(), {
          content: "# Edited fork",
        }),
      ).resolves.toMatchObject({
        content: "# Edited fork",
        revision_id: "fork-draft-2",
        forked_from_revision_id: "release-1",
        sourceRelease: {
          id: "release-1",
          version: "2.1.0",
          contentDigest: "source-digest",
        },
      });

      expect(source).toEqual(
        expect.objectContaining({
          content: "# Original content",
          author_id: "source-author",
          approved_revision_id: "release-1",
        }),
      );
      expect(source.approved_revision).toEqual(
        expect.objectContaining({
          id: "release-1",
          status: "approved",
          version: "2.1.0",
          content: "# Original content",
        }),
      );
      expect(fork).toEqual(
        expect.objectContaining({
          scope: PrismaSkillScope.personal,
          author_id: TEST_USER_ID,
          forked_from_revision_id: "release-1",
        }),
      );
    });

    it("should throw NotFoundException when skill not found", async () => {
      repository.get.mockResolvedValue(null);

      await expect(
        service.fork(TEST_SKILL_ID, createUserContext(), {
          scope: InternalSkillScope.PERSONAL,
          source_release_id: "release-1",
        } satisfies ForkSkillDto),
      ).rejects.toThrow(NotFoundException);
    });

    it("should validate scope on fork", async () => {
      const skill = createMockSkill();
      repository.get.mockResolvedValue(skill);
      const user = createUserContext({ tenantId: null });

      await expect(
        service.fork(TEST_SKILL_ID, user, {
          scope: InternalSkillScope.ORGANIZATION,
          source_release_id: "release-1",
        } satisfies ForkSkillDto),
      ).rejects.toThrow(BadRequestException);
    });

    it("should reject fork of a skill outside authorized team/tenant scope", async () => {
      repository.get.mockResolvedValue(
        createMockSkill({
          scope: PrismaSkillScope.team,
          team_id: "other-team",
          author_id: "other-user",
          approved_revision_id: "release-1",
          approved_revision: { id: "release-1", status: "approved" },
        }),
      );

      await expect(
        service.fork(TEST_SKILL_ID, createUserContext(), {
          scope: InternalSkillScope.PERSONAL,
          source_release_id: "release-1",
        } satisfies ForkSkillDto),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe("correlation authorization and reads", () => {
    const teamSkill = createMockSkill({
      id: "team-skill",
      scope: PrismaSkillScope.team,
      tenant_id: TEST_TENANT_ID,
      team_id: TEST_TEAM_ID,
      author_id: "team-owner",
    });
    const member = createUserContext({
      activeTeamId: TEST_TEAM_ID,
      teamIds: [TEST_TEAM_ID],
    });
    const maintainer = createUserContext({
      activeTeamId: TEST_TEAM_ID,
      teamIds: [TEST_TEAM_ID],
    });

    it.each(["create", "update", "delete"])(
      "rejects a team member without an explicit grant attempting correlation %s",
      async () => {
        repository.get.mockResolvedValue(teamSkill);
        await expect(
          service.assertCorrelationAccess(["team-skill"], member),
        ).rejects.toThrow(ForbiddenException);
      },
    );

    it("rejects correlation access across team and tenant boundaries", async () => {
      repository.get
        .mockResolvedValueOnce({
          ...teamSkill,
          maintainer_grants: [{ user_id: TEST_USER_ID, revoked_at: null }],
        })
        .mockResolvedValueOnce(
          createMockSkill({
            id: "other-team-skill",
            scope: PrismaSkillScope.team,
            team_id: "other-team",
            author_id: TEST_USER_ID,
          }),
        );
      permissions.hasPermission.mockResolvedValue(true);
      await expect(
        service.assertCorrelationAccess(
          ["team-skill", "other-team-skill"],
          createUserContext({
            activeTeamId: TEST_TEAM_ID,
            teamIds: [TEST_TEAM_ID, "other-team"],
          }),
        ),
      ).rejects.toThrow(BadRequestException);

      repository.get.mockResolvedValue(
        createMockSkill({
          id: "other-tenant-skill",
          scope: PrismaSkillScope.organization,
          tenant_id: "other-tenant",
          author_id: TEST_USER_ID,
        }),
      );
      await expect(
        service.assertCorrelationAccess(["other-tenant-skill"], member),
      ).rejects.toThrow(NotFoundException);
    });

    it("rejects an active editor grant from mutating correlations without mutation authority", async () => {
      repository.get.mockResolvedValue({
        ...teamSkill,
        maintainer_grants: [{ user_id: TEST_USER_ID, revoked_at: null }],
      });

      await expect(
        service.assertCorrelationAccess(["team-skill"], maintainer),
      ).rejects.toThrow(ForbiddenException);

      permissions.hasPermission.mockResolvedValue(true);
      await expect(
        service.assertCorrelationAccess(["team-skill"], member),
      ).resolves.toBeUndefined();
    });

    it("returns retirement for correlation writes against marketplace rows", async () => {
      repository.get.mockResolvedValue(
        createMockSkill({
          scope: PrismaSkillScope.marketplace,
        }),
      );
      await expect(
        service.assertCorrelationAccess(["marketplace-skill"], member),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: "MARKETPLACE_RETIRED" }),
      });
    });

    it.each([
      [
        "team",
        createMockSkill({
          scope: PrismaSkillScope.team,
          team_id: "other-team",
        }),
      ],
      [
        "organization",
        createMockSkill({
          scope: PrismaSkillScope.organization,
          tenant_id: "other-tenant",
        }),
      ],
      [
        "personal",
        createMockSkill({
          scope: PrismaSkillScope.personal,
          author_id: "other-user",
        }),
      ],
    ])(
      "rejects read access for unauthorized %s skills",
      async (_scope, skill) => {
        repository.get.mockResolvedValue(skill);
        await expect(
          service.assertSkillReadable(skill.id, member),
        ).rejects.toThrow(NotFoundException);
      },
    );

    it("rejects a batch when any requested skill is unauthorized", async () => {
      repository.get.mockResolvedValueOnce(teamSkill).mockResolvedValueOnce(
        createMockSkill({
          id: "private-skill",
          scope: PrismaSkillScope.personal,
          author_id: "other-user",
        }),
      );
      await expect(
        service.assertSkillsReadable(["team-skill", "private-skill"], member),
      ).rejects.toThrow(NotFoundException);
    });

    it("filters relations whose counterpart is not readable", async () => {
      const readable = createMockSkill({
        id: "readable",
        scope: PrismaSkillScope.team,
        team_id: TEST_TEAM_ID,
      });
      const privateSkill = createMockSkill({
        id: "private",
        scope: PrismaSkillScope.personal,
        author_id: "other-user",
      });
      repository.get.mockImplementation((id: string) =>
        Promise.resolve(id === readable.id ? readable : privateSkill),
      );
      const row = {
        id: "corr-1",
        skillAId: readable.id,
        skillAName: "Readable",
        skillACategory: "backend",
        skillBId: privateSkill.id,
        skillBName: "Private",
        skillBCategory: "backend",
        label: "",
        strength: 0.5,
        createdBy: "owner",
        createdAt: new Date(),
      } satisfies SkillCorrelationResponseDto;

      await expect(
        service.filterReadableCorrelations([row], member),
      ).resolves.toEqual([]);
    });
  });

  describe("rate", () => {
    it("should rate a viewable internal skill", async () => {
      repository.get.mockResolvedValue(
        createMockSkill({
          scope: PrismaSkillScope.personal,
          author_id: TEST_USER_ID,
          tenant_id: null,
          team_id: null,
        }),
      );
      repository.rateSkill.mockResolvedValue({ rating: 4 });

      const result = await service.rate(TEST_SKILL_ID, createUserContext(), 4);

      expect(result).toEqual({ rating: 4 });
      expect(repository.rateSkill).toHaveBeenCalledWith(
        TEST_SKILL_ID,
        TEST_USER_ID,
        4,
      );
    });

    it("should throw BadRequestException for rating below 1", async () => {
      await expect(
        service.rate(TEST_SKILL_ID, createUserContext(), 0),
      ).rejects.toThrow(BadRequestException);
    });

    it("should throw BadRequestException for rating above 5", async () => {
      await expect(
        service.rate(TEST_SKILL_ID, createUserContext(), 6),
      ).rejects.toThrow(BadRequestException);
    });

    it("should reject rating of a skill in another tenant", async () => {
      repository.get.mockResolvedValue(
        createMockSkill({
          scope: PrismaSkillScope.organization,
          tenant_id: "other-tenant",
        }),
      );

      await expect(
        service.rate(TEST_SKILL_ID, createUserContext(), 4),
      ).rejects.toThrow(NotFoundException);
      expect(repository.rateSkill).not.toHaveBeenCalled();
    });

    it("should accept boundary ratings 1 and 5", async () => {
      repository.get.mockResolvedValue(
        createMockSkill({
          scope: PrismaSkillScope.personal,
          author_id: TEST_USER_ID,
          tenant_id: null,
          team_id: null,
        }),
      );
      repository.rateSkill.mockResolvedValue({ rating: 1 });
      await service.rate(TEST_SKILL_ID, createUserContext(), 1);
      repository.rateSkill.mockResolvedValue({ rating: 5 });
      await service.rate(TEST_SKILL_ID, createUserContext(), 5);
      expect(repository.rateSkill).toHaveBeenLastCalledWith(
        TEST_SKILL_ID,
        TEST_USER_ID,
        5,
      );
    });
  });

  describe("getUserRating", () => {
    it("should return user rating only for a viewable skill", async () => {
      repository.get.mockResolvedValue(
        createMockSkill({
          scope: PrismaSkillScope.personal,
          author_id: TEST_USER_ID,
          tenant_id: null,
          team_id: null,
        }),
      );
      repository.getUserRating.mockResolvedValue({ rating: 5 });

      const result = await service.getUserRating(
        TEST_SKILL_ID,
        createUserContext(),
      );

      expect(result).toEqual({ rating: 5 });
    });

    it("should return null when no rating exists", async () => {
      repository.get.mockResolvedValue(
        createMockSkill({
          scope: PrismaSkillScope.personal,
          author_id: TEST_USER_ID,
          tenant_id: null,
          team_id: null,
        }),
      );
      repository.getUserRating.mockResolvedValue(null);

      const result = await service.getUserRating(
        TEST_SKILL_ID,
        createUserContext(),
      );

      expect(result).toEqual({ rating: null });
    });

    it("should return null rating when row exists but rating field is absent", async () => {
      repository.get.mockResolvedValue(
        createMockSkill({
          scope: PrismaSkillScope.personal,
          author_id: TEST_USER_ID,
          tenant_id: null,
          team_id: null,
        }),
      );
      repository.getUserRating.mockResolvedValue({ rating: undefined });

      const result = await service.getUserRating(
        TEST_SKILL_ID,
        createUserContext(),
      );

      expect(result).toEqual({ rating: null });
    });

    it("should reject a rating lookup for an unreadable personal skill", async () => {
      repository.get.mockResolvedValue(
        createMockSkill({
          scope: PrismaSkillScope.personal,
          author_id: "other-user",
          tenant_id: null,
          team_id: null,
        }),
      );

      await expect(
        service.getUserRating(TEST_SKILL_ID, createUserContext()),
      ).rejects.toThrow(NotFoundException);
      expect(repository.getUserRating).not.toHaveBeenCalled();
    });

    it("returns the locked retirement diagnostic before reading a historical marketplace rating", async () => {
      repository.get.mockResolvedValue(
        createMockSkill({ scope: PrismaSkillScope.marketplace }),
      );

      await expect(
        service.getUserRating(TEST_SKILL_ID, createUserContext()),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: "MARKETPLACE_RETIRED",
          message:
            "The public marketplace was retired; use the internal Skills library.",
        }),
      });
      expect(repository.getUserRating).not.toHaveBeenCalled();
    });
  });

  describe("export", () => {
    it("should export in cursor format", async () => {
      const skill = createMockSkill({
        ...approvedReadFields,
        scope: PrismaSkillScope.personal,
      });
      repository.get.mockResolvedValue(skill);

      const result = await service.export(
        TEST_SKILL_ID,
        "cursor",
        createUserContext(),
      );

      expect(result).toContain("---");
      expect(result).toContain("alwaysApply: true");
      expect(result).toContain("# Test Content");
    });

    it("should export in claude format", async () => {
      const skill = createMockSkill({
        ...approvedReadFields,
        scope: PrismaSkillScope.personal,
      });
      repository.get.mockResolvedValue(skill);

      const result = await service.export(
        TEST_SKILL_ID,
        "claude",
        createUserContext(),
      );

      expect(result).toBe("# CLAUDE.md\n\n# Test Content");
    });

    it("should export in skill_md format with frontmatter", async () => {
      const skill = createMockSkill({
        ...approvedReadFields,
        scope: PrismaSkillScope.personal,
      });
      repository.get.mockResolvedValue(skill);

      const result = await service.export(
        TEST_SKILL_ID,
        "skill_md",
        createUserContext(),
      );

      expect(result).toContain("name: Test Skill");
      expect(result).toContain("description: A test skill");
    });

    it("should export copilot and windsurf formats", async () => {
      const skill = createMockSkill({
        ...approvedReadFields,
        scope: PrismaSkillScope.personal,
      });
      repository.get.mockResolvedValue(skill);

      const copilot = await service.export(
        TEST_SKILL_ID,
        "copilot",
        createUserContext(),
      );
      const windsurf = await service.export(
        TEST_SKILL_ID,
        "windsurf",
        createUserContext(),
      );

      expect(copilot).toContain("GitHub Copilot");
      expect(windsurf).toContain("Windsurf");
    });

    it("should export additional agent formats", async () => {
      const skill = createMockSkill({
        ...approvedReadFields,
        scope: PrismaSkillScope.personal,
        description: null,
      });
      repository.get.mockResolvedValue(skill);

      const formats: ExportFormat[] = [
        "opencode",
        "cline",
        "roo",
        "amp",
        "goose",
        "kiro",
        "codex",
        "droid",
        "gemini",
        "kilo",
        "trae",
        "vscode",
        "antigravity",
      ];
      for (const f of formats) {
        const out = await service.export(TEST_SKILL_ID, f, createUserContext());
        expect(out.length).toBeGreaterThan(0);
      }
    });

    it("should use empty description in cursor export when null", async () => {
      const skill = createMockSkill({
        ...approvedReadFields,
        scope: PrismaSkillScope.personal,
        description: null,
      });
      repository.get.mockResolvedValue(skill);
      const out = await service.export(
        TEST_SKILL_ID,
        "cursor",
        createUserContext(),
      );
      expect(out).toContain("description: ");
    });

    it("should return raw content for unknown export format (default switch branch)", async () => {
      const skill = createMockSkill({
        ...approvedReadFields,
        scope: PrismaSkillScope.personal,
        content: "legacy body",
        approved_revision: {
          ...approvedReadFields.approved_revision,
          content: "only body",
        },
      });
      repository.get.mockResolvedValue(skill);
      const out = await service.export(
        TEST_SKILL_ID,
        "not-a-real-format" as ExportFormat,
        createUserContext(),
      );
      expect(out).toBe("only body");
    });
  });

  describe("exportMerged", () => {
    it("should merge all skills and export", async () => {
      const skills = [
        { name: "Skill 1", content: "Content 1" },
        { name: "Skill 2", content: "Content 2" },
      ];
      repository.list.mockResolvedValue({
        data: skills,
        total: skills.length,
        limit: 100,
        offset: 0,
      });

      const result = await service.exportMerged(createUserContext(), "claude");

      expect(result).toContain("# CLAUDE.md");
      expect(result).toContain("# Skill 1");
      expect(result).toContain("# Skill 2");
      expect(repository.list).toHaveBeenCalledWith(
        TEST_USER_ID,
        TEST_TENANT_ID,
        [TEST_TEAM_ID],
        expect.objectContaining({ officialOnly: true }),
      );
    });

    it("requires an explicit opt-out to export workspace drafts", async () => {
      repository.list.mockResolvedValue({
        data: [],
        total: 0,
        limit: 100,
        offset: 0,
      });

      await service.exportMerged(createUserContext(), "claude", false);

      expect(repository.list).toHaveBeenCalledWith(
        TEST_USER_ID,
        TEST_TENANT_ID,
        [TEST_TEAM_ID],
        expect.objectContaining({ officialOnly: false }),
      );
    });
  });

  describe("listGithubFiles", () => {
    let fetchSpy: jest.SpyInstance;

    afterEach(() => {
      fetchSpy?.mockRestore();
    });

    it("should list .md files using branch from URL (single tree fetch)", async () => {
      fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        json: async () => ({
          tree: [
            { path: "README.md", type: "blob" },
            { path: "src/index.ts", type: "blob" },
          ],
        }),
      } as Response);

      const result = await service.listGithubFiles(
        "https://github.com/acme/docs/tree/main",
      );

      expect(result.branch).toBe("main");
      expect(result.files).toEqual([
        expect.objectContaining({ path: "README.md" }),
      ]);
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it("should resolve default branch when not in URL", async () => {
      fetchSpy = jest
        .spyOn(global, "fetch")
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ default_branch: "develop" }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            tree: [{ path: "a.md", type: "blob" }],
          }),
        } as Response);

      const result = await service.listGithubFiles(
        "https://github.com/acme/repo",
      );

      expect(result.branch).toBe("develop");
      expect(result.files).toHaveLength(1);
    });

    it("should reject invalid GitHub URL", async () => {
      fetchSpy = jest.spyOn(global, "fetch");

      await expect(service.listGithubFiles("not-a-url")).rejects.toThrow(
        BadRequestException,
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("should reject when repository has no markdown files", async () => {
      fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        json: async () => ({
          tree: [{ path: "README.txt", type: "blob" }],
        }),
      } as Response);

      await expect(
        service.listGithubFiles("https://github.com/o/r/tree/x"),
      ).rejects.toThrow(BadRequestException);
    });

    it("should reject when GitHub tree fetch fails", async () => {
      fetchSpy = jest
        .spyOn(global, "fetch")
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ default_branch: "main" }),
        } as Response)
        .mockResolvedValueOnce({ ok: false, status: 404 } as Response);

      await expect(
        service.listGithubFiles("https://github.com/acme/repo"),
      ).rejects.toThrow(BadRequestException);
    });

    it("should reject when default branch metadata fetch fails", async () => {
      fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({
        ok: false,
        status: 404,
      } as Response);

      await expect(
        service.listGithubFiles("https://github.com/acme/missing-repo"),
      ).rejects.toThrow(BadRequestException);
    });

    it("should treat missing tree array as empty and reject when no md files", async () => {
      fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        json: async () => ({}),
      } as Response);

      await expect(
        service.listGithubFiles("https://github.com/o/r/tree/main"),
      ).rejects.toThrow(BadRequestException);
    });

    it("should accept github URL without scheme and ignore tree nodes (non-blob)", async () => {
      fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        json: async () => ({
          tree: [
            { path: "src", type: "tree" },
            { path: "readme.md", type: "blob" },
            { path: "notes.md", type: "blob" },
          ],
        }),
      } as Response);

      const result = await service.listGithubFiles(
        "github.com/acme/docs/tree/main/",
      );

      expect(result.repo).toBe("acme/docs");
      expect(result.files.map((f) => f.path)).toEqual([
        "readme.md",
        "notes.md",
      ]);
    });

    it("should parse repository URL with .git suffix", async () => {
      fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        json: async () => ({
          tree: [{ path: "a.md", type: "blob" }],
        }),
      } as Response);

      const result = await service.listGithubFiles(
        "https://github.com/acme/repo.git/tree/develop",
      );

      expect(result.branch).toBe("develop");
      expect(result.files).toHaveLength(1);
    });
  });

  describe("importFromGithub", () => {
    let fetchSpy: jest.SpyInstance;

    afterEach(() => {
      fetchSpy?.mockRestore();
    });

    it("should throw when paths is undefined", async () => {
      await expect(
        service.importFromGithub(
          createUserContext(),
          createImportSkillDto({
            scope: InternalSkillScope.PERSONAL,
            paths: undefined,
          }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it("should throw when no file paths selected", async () => {
      await expect(
        service.importFromGithub(
          createUserContext(),
          createImportSkillDto({
            scope: InternalSkillScope.PERSONAL,
            paths: [],
          }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it("should use branch from URL without extra metadata fetch", async () => {
      fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        text: async () => "---\nname: From FM\ndescription: D\n---\nbody",
      } as Response);
      repository.create.mockResolvedValue({ id: "imp-1" });

      const result = await service.importFromGithub(
        createUserContext(),
        createImportSkillDto({
          url: "https://github.com/org/repo/tree/feature",
          paths: ["foo.md"],
          scope: InternalSkillScope.PERSONAL,
        }),
      );

      expect(result).toHaveLength(1);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining("ref=feature"),
        expect.any(Object),
      );
    });

    it("resolves the moving branch to the GitHub commit SHA", async () => {
      fetchSpy = jest
        .spyOn(global, "fetch")
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            content: Buffer.from("# Provenance").toString("base64"),
            encoding: "base64",
            sha: "blob-sha-must-not-be-source-commit",
            html_url: "https://github.com/o/r/blob/main/skill.md",
          }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [
            { sha: "commit-sha-for-main-at-import", author: { login: "ada" } },
          ],
        } as Response);
      repository.create.mockResolvedValue({ id: "imported-1" });

      await service.importFromGithub(
        createUserContext(),
        createImportSkillDto({
          paths: ["skill.md"],
          scope: InternalSkillScope.PERSONAL,
        }),
      );

      expect(repository.create).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Object),
        expect.objectContaining({
          source_commit: "commit-sha-for-main-at-import",
          source_url: "https://github.com/o/r/blob/main/skill.md",
          canonical_package: expect.objectContaining({
            origin: {
              repository: "o/r",
              path: "skill.md",
              commit: "commit-sha-for-main-at-import",
              author: "ada",
              url: "https://github.com/o/r/blob/main/skill.md",
            },
          }),
        }),
        expect.any(Function),
      );
    });

    it("falls back honestly when GitHub cannot resolve a commit SHA", async () => {
      fetchSpy = jest
        .spyOn(global, "fetch")
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            content: Buffer.from("# No commit").toString("base64"),
            encoding: "base64",
          }),
        } as Response)
        .mockResolvedValueOnce({ ok: false } as Response);
      repository.create.mockResolvedValue({ id: "imported-no-commit" });

      await service.importFromGithub(
        createUserContext(),
        createImportSkillDto({
          paths: ["skill.md"],
          scope: InternalSkillScope.PERSONAL,
        }),
      );

      expect(repository.create).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Object),
        expect.objectContaining({ source_commit: undefined }),
        expect.any(Function),
      );
    });

    it("rejects the whole batch when one GitHub path cannot be downloaded", async () => {
      fetchSpy = jest
        .spyOn(global, "fetch")
        .mockResolvedValueOnce({ ok: false, status: 404 } as Response)
        .mockResolvedValueOnce({
          ok: true,
          text: async () => "# Title from md\nbody",
        } as Response);

      await expect(
        service.importFromGithub(
          createUserContext(),
          createImportSkillDto({
            paths: ["bad.md", "good.md"],
            scope: InternalSkillScope.PERSONAL,
          }),
        ),
      ).rejects.toThrow(BadRequestException);
      expect(repository.create).not.toHaveBeenCalled();
      expect(repository.createMany).not.toHaveBeenCalled();
    });

    describe("download_url hardening (ALY-96, AC-04)", () => {
      let helperSpy: jest.SpyInstance;
      const FIXED_MESSAGE = "Failed to fetch GitHub file";

      const arrange = (downloadUrl: string) => {
        fetchSpy = jest
          .spyOn(global, "fetch")
          .mockResolvedValueOnce({
            ok: true,
            json: async () => ({ download_url: downloadUrl }),
          } as Response)
          .mockResolvedValue({ ok: false } as Response);
        repository.create.mockResolvedValue({ id: "imp-dl" });
      };

      const runImport = (overrides: Record<string, unknown> = {}) =>
        service.importFromGithub(
          createUserContext(),
          createImportSkillDto({
            paths: ["skill.md"],
            scope: InternalSkillScope.PERSONAL,
            ...overrides,
          }),
        );

      beforeEach(() => {
        helperSpy = jest
          .spyOn(safeFetchModule, "safeFetch")
          .mockResolvedValue("# From raw");
      });

      afterEach(() => {
        helperSpy.mockRestore();
      });

      it.each([
        "https://raw.githubusercontent.com/o/r/main/skill.md",
        "https://RAW.GITHUBUSERCONTENT.COM/o/r/main/skill.md",
      ])("fetches %s through the helper with redirects disabled", async (url) => {
        arrange(url);

        await runImport();

        expect(helperSpy).toHaveBeenCalledTimes(1);
        expect(helperSpy).toHaveBeenCalledWith(
          "https://raw.githubusercontent.com/o/r/main/skill.md",
          { followRedirects: false },
        );
        expect(repository.create).toHaveBeenCalledWith(
          expect.any(String),
          expect.any(Object),
          expect.objectContaining({ content: expect.stringContaining("From raw") }),
          expect.any(Function),
        );
      });

      it.each([
        ["another host", "https://evil.example/o/r/main/skill.md"],
        ["plain http", "http://raw.githubusercontent.com/o/r/main/skill.md"],
        ["suffix host", "https://raw.githubusercontent.com.evil.com/skill.md"],
        ["userinfo host swap", "https://raw.githubusercontent.com@evil.com/skill.md"],
        ["userinfo", "https://user:pw@raw.githubusercontent.com/skill.md"],
        ["explicit port", "https://raw.githubusercontent.com:8443/skill.md"],
        ["explicit default port", "https://raw.githubusercontent.com:443/skill.md"],
        ["trailing dot", "https://raw.githubusercontent.com./skill.md"],
        ["subdomain", "https://x.raw.githubusercontent.com/skill.md"],
        ["metadata IP", "http://169.254.169.254/latest/meta-data"],
        ["not a URL", "not a url"],
      ])("refuses %s without any fetch and with the fixed message", async (_l, url) => {
        arrange(url);

        const err = await runImport().catch((e) => e);

        expect(err).toBeInstanceOf(BadRequestException);
        expect(err.message).toBe(FIXED_MESSAGE);
        expect(helperSpy).not.toHaveBeenCalled();
        expect(repository.create).not.toHaveBeenCalled();
      });

      it("maps any helper failure to the same fixed message", async () => {
        arrange("https://raw.githubusercontent.com/o/r/main/skill.md");
        helperSpy.mockRejectedValue(
          new safeFetchModule.SafeFetchError("redirect", "raw.githubusercontent.com", 302),
        );

        const err = await runImport().catch((e) => e);

        expect(err).toBeInstanceOf(BadRequestException);
        expect(err.message).toBe(FIXED_MESSAGE);
        expect(repository.create).not.toHaveBeenCalled();
      });

      it("keeps the plain-fetch text fallback when download_url is absent", async () => {
        fetchSpy = jest
          .spyOn(global, "fetch")
          .mockResolvedValueOnce({
            ok: true,
            json: async () => ({}),
            text: async () => "# Fallback",
          } as Response)
          .mockResolvedValue({ ok: false } as Response);
        repository.create.mockResolvedValue({ id: "imp-fb" });

        await runImport();

        expect(helperSpy).not.toHaveBeenCalled();
      });
    });

    describe("repository name charset (ALY-96, D-05)", () => {
      it.each([
        "https://github.com/../repo",
        "https://github.com/owner/..",
        "https://github.com/./repo",
        "https://github.com/ow ner/repo",
        "https://github.com/owner/re%2Fpo",
        "https://github.com/ow@ner/repo",
      ])("rejects %s before any request", async (url) => {
        const spy = jest.spyOn(global, "fetch");
        await expect(service.listGithubFiles(url)).rejects.toThrow(
          BadRequestException,
        );
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
      });
    });

    it("preserves team destination capability for legacy GitHub imports", async () => {
      fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        text: async () => "# Team skill",
      } as Response);
      repository.isSkillContainerOwner.mockResolvedValue(true);
      repository.create.mockResolvedValue({
        id: "team-import-1",
        scope: PrismaSkillScope.team,
      });

      await service.importFromGithub(createUserContext(), {
        url: "https://github.com/o/r/tree/main",
        paths: ["good.md"],
        scope: InternalSkillScope.TEAM,
      } as ImportSkillDto);

      expect(repository.create).toHaveBeenCalledWith(
        TEST_USER_ID,
        {
          scope: "team",
          ownerId: TEST_TEAM_ID,
          tenantId: TEST_TENANT_ID,
          teamId: TEST_TEAM_ID,
        },
        expect.objectContaining({ scope: "team", source_type: "github" }),
        expect.any(Function),
      );
    });

    it("rejects URL metacharacters before contacting GitHub", async () => {
      fetchSpy = jest.spyOn(global, "fetch");

      await expect(
        service.importFromGithub(
          createUserContext(),
          createImportSkillDto({
            paths: ["skills/evil?.md"],
            scope: InternalSkillScope.PERSONAL,
          }),
        ),
      ).rejects.toThrow(BadRequestException);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("rejects traversal paths before contacting GitHub", async () => {
      fetchSpy = jest.spyOn(global, "fetch");

      await expect(
        service.importFromGithub(
          createUserContext(),
          createImportSkillDto({
            paths: ["../secret.md"],
            scope: InternalSkillScope.PERSONAL,
          }),
        ),
      ).rejects.toThrow(BadRequestException);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("derives title from markdown h1 when frontmatter has no name", async () => {
      fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        text: async () => "# Hello From H1\n\nbody",
      } as Response);
      repository.create.mockResolvedValue({ id: "imp-h1" });

      await service.importFromGithub(
        createUserContext(),
        createImportSkillDto({
          paths: ["x.md"],
          scope: InternalSkillScope.PERSONAL,
        }),
      );

      expect(repository.create).toHaveBeenCalledWith(
        TEST_USER_ID,
        {
          scope: "personal",
          ownerId: TEST_USER_ID,
          tenantId: null,
          teamId: null,
        },
        expect.objectContaining({ name: "Hello From H1" }),
        expect.any(Function),
      );
    });

    it("uses filename-based title when there is no heading", async () => {
      fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        text: async () => "plain text only",
      } as Response);
      repository.create.mockResolvedValue({ id: "imp-fn" });

      await service.importFromGithub(
        createUserContext(),
        createImportSkillDto({
          paths: ["my_skill_file.md"],
          scope: InternalSkillScope.PERSONAL,
        }),
      );

      expect(repository.create).toHaveBeenCalledWith(
        TEST_USER_ID,
        {
          scope: "personal",
          ownerId: TEST_USER_ID,
          tenantId: null,
          teamId: null,
        },
        expect.objectContaining({ name: "My Skill File" }),
        expect.any(Function),
      );
    });

    it("should throw BadRequestException for invalid repo URL", async () => {
      await expect(
        service.importFromGithub(
          createUserContext(),
          createImportSkillDto({
            url: "https://example.com/x",
            paths: ["a.md"],
            scope: InternalSkillScope.PERSONAL,
          }),
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it("should resolve default branch when URL has no /tree/ segment", async () => {
      fetchSpy = jest
        .spyOn(global, "fetch")
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ default_branch: "develop" }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          text: async () => "---\nname: N\ndescription: D\n---\nbody",
        } as Response);
      repository.create.mockResolvedValue({ id: "imp-br" });

      await service.importFromGithub(
        createUserContext(),
        createImportSkillDto({
          url: "https://github.com/org/repo",
          paths: ["skill.md"],
          scope: InternalSkillScope.PERSONAL,
        }),
      );

      expect(global.fetch).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining("ref=develop"),
        expect.any(Object),
      );
    });

    it("imports YAML frontmatter with name but no description line", async () => {
      fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        text: async () => "---\nname: Title Only\n---\n# Ignored\n",
      } as Response);
      repository.create.mockResolvedValue({ id: "imp-fm" });

      await service.importFromGithub(
        createUserContext(),
        createImportSkillDto({
          paths: ["a.md"],
          scope: InternalSkillScope.PERSONAL,
        }),
      );

      expect(repository.create).toHaveBeenCalledWith(
        TEST_USER_ID,
        {
          scope: "personal",
          ownerId: TEST_USER_ID,
          tenantId: null,
          teamId: null,
        },
        expect.objectContaining({
          name: "Title Only",
          description: undefined,
        }),
        expect.any(Function),
      );
    });

    it("uses H1 when frontmatter exists but has no name field", async () => {
      fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        text: async () => "---\nfoo: bar\n---\n# From H1\n",
      } as Response);
      repository.create.mockResolvedValue({ id: "imp-h1" });

      await service.importFromGithub(
        createUserContext(),
        createImportSkillDto({
          paths: ["b.md"],
          scope: InternalSkillScope.PERSONAL,
        }),
      );

      expect(repository.create).toHaveBeenCalledWith(
        TEST_USER_ID,
        {
          scope: "personal",
          ownerId: TEST_USER_ID,
          tenantId: null,
          teamId: null,
        },
        expect.objectContaining({ name: "From H1" }),
        expect.any(Function),
      );
    });

    it("imports YAML frontmatter with both name and description", async () => {
      fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        text: async () =>
          "---\nname: Full FM\ndescription: Subtitle here\n---\nbody\n",
      } as Response);
      repository.create.mockResolvedValue({ id: "imp-full" });

      await service.importFromGithub(
        createUserContext(),
        createImportSkillDto({
          paths: ["full.md"],
          scope: InternalSkillScope.PERSONAL,
        }),
      );

      expect(repository.create).toHaveBeenCalledWith(
        TEST_USER_ID,
        {
          scope: "personal",
          ownerId: TEST_USER_ID,
          tenantId: null,
          teamId: null,
        },
        expect.objectContaining({
          name: "Full FM",
          description: "Subtitle here",
        }),
        expect.any(Function),
      );
    });
  });

  describe("submitForReview", () => {
    const sharedDraft = (overrides: Record<string, unknown> = {}) =>
      createMockSkill({
        scope: PrismaSkillScope.team,
        author_id: "historical-author",
        tenant_id: TEST_TENANT_ID,
        team_id: TEST_TEAM_ID,
        content: "# Draft body",
        revisions: [
          {
            id: "revision-1",
            skill_id: TEST_SKILL_ID,
            status: "draft",
            content: "# Draft body",
            content_digest: "digest-1",
            version: "1.0",
          },
        ],
        maintainer_grants: [{ user_id: TEST_USER_ID, revoked_at: null }],
        ...overrides,
      });

    const createLifecycle = () => ({
      createSubmission: jest.fn(),
      getSubmission: jest.fn(),
      getSubmissionById: jest.fn(),
      decideSubmission: jest.fn(),
    });

    const createSubmissionService = async (
      lifecycle: ReturnType<typeof createLifecycle>,
      governance = { assertCanDecide: jest.fn() },
    ) => {
      const module = await Test.createTestingModule({
        providers: [
          SkillsService,
          { provide: SkillsRepository, useValue: repository },
          { provide: SkillLifecycleRepository, useValue: lifecycle },
          { provide: PermissionsService, useValue: permissions },
          { provide: GovernanceAuthorizationService, useValue: governance },
        ],
      }).compile();
      return module.get(SkillsService);
    };

    it("submits a shared draft through the explicit maintainer grant", async () => {
      const lifecycle = createLifecycle();
      const expected = {
        submission_id: "submission-1",
        skill_id: TEST_SKILL_ID,
        revision_id: "revision-1",
        version: "1.0",
        author_id: "historical-author",
        owner_id: TEST_TEAM_ID,
        scope: "team",
        submitted_at: new Date("2026-08-20T10:00:00.000Z"),
        status: "pending",
      };
      lifecycle.createSubmission.mockResolvedValue(expected);
      repository.get.mockResolvedValue(sharedDraft());
      const submissionService = await createSubmissionService(lifecycle);

      await expect(
        submissionService.submitForReview(TEST_SKILL_ID, createUserContext(), {
          revisionId: "revision-1",
          scope: "team",
          tenantId: TEST_TENANT_ID,
          teamId: TEST_TEAM_ID,
          comment: "Please review",
        }),
      ).resolves.toEqual(expected);

      expect(lifecycle.createSubmission).toHaveBeenCalledWith(
        TEST_SKILL_ID,
        "revision-1",
        TEST_USER_ID,
        expect.objectContaining({
          ownerId: TEST_TEAM_ID,
          tenantId: TEST_TENANT_ID,
          teamId: TEST_TEAM_ID,
          scope: "team",
          comment: "Please review",
        }),
      );
    });

    it("denies a membership-only actor without mutating the submission", async () => {
      const lifecycle = createLifecycle();
      repository.get.mockResolvedValue(sharedDraft({ maintainer_grants: [] }));
      const submissionService = await createSubmissionService(lifecycle);

      await expect(
        submissionService.submitForReview(TEST_SKILL_ID, createUserContext(), {
          revisionId: "revision-1",
          scope: "team",
          teamId: TEST_TEAM_ID,
          tenantId: TEST_TENANT_ID,
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(lifecycle.createSubmission).not.toHaveBeenCalled();
    });

    it("rejects personal and inactive skills before persistence", async () => {
      const lifecycle = createLifecycle();
      repository.get.mockResolvedValue(
        sharedDraft({
          scope: PrismaSkillScope.personal,
          author_id: TEST_USER_ID,
        }),
      );
      const submissionService = await createSubmissionService(lifecycle);

      await expect(
        submissionService.submitForReview(TEST_SKILL_ID, createUserContext(), {
          revisionId: "revision-1",
          scope: "team",
        }),
      ).rejects.toThrow(BadRequestException);
      expect(lifecycle.createSubmission).not.toHaveBeenCalled();

      repository.get.mockResolvedValue(sharedDraft({ is_active: false }));
      await expect(
        submissionService.submitForReview(TEST_SKILL_ID, createUserContext(), {
          revisionId: "revision-1",
          scope: "team",
          teamId: TEST_TEAM_ID,
          tenantId: TEST_TENANT_ID,
        }),
      ).rejects.toThrow(ConflictException);
      expect(lifecycle.createSubmission).not.toHaveBeenCalled();
    });

    it("rejects inconsistent containers and missing revisions without mutation", async () => {
      const lifecycle = createLifecycle();
      repository.get.mockResolvedValue(sharedDraft());
      const submissionService = await createSubmissionService(lifecycle);
      lifecycle.createSubmission.mockRejectedValueOnce(
        new Error("Revision not found"),
      );

      await expect(
        submissionService.submitForReview(TEST_SKILL_ID, createUserContext(), {
          revisionId: "missing",
          scope: "team",
          teamId: TEST_TEAM_ID,
          tenantId: TEST_TENANT_ID,
        }),
      ).rejects.toThrow(NotFoundException);
      await expect(
        submissionService.submitForReview(TEST_SKILL_ID, createUserContext(), {
          revisionId: "revision-1",
          scope: "team",
          teamId: "other-team",
          tenantId: TEST_TENANT_ID,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(lifecycle.createSubmission).toHaveBeenCalledTimes(1);
    });

    it("maps duplicate pending and invalid lifecycle failures to actionable conflicts", async () => {
      const lifecycle = createLifecycle();
      repository.get.mockResolvedValue(sharedDraft());
      lifecycle.createSubmission.mockRejectedValueOnce(
        new Error("A pending submission already exists for this skill"),
      );
      const submissionService = await createSubmissionService(lifecycle);

      const input = {
        revisionId: "revision-1",
        scope: "team" as const,
        teamId: TEST_TEAM_ID,
        tenantId: TEST_TENANT_ID,
      };
      await expect(
        submissionService.submitForReview(
          TEST_SKILL_ID,
          createUserContext(),
          input,
        ),
      ).rejects.toThrow(ConflictException);

      lifecycle.createSubmission.mockRejectedValueOnce(
        new Error(
          "Only draft revisions can be submitted; current status is approved",
        ),
      );
      await expect(
        submissionService.submitForReview(
          TEST_SKILL_ID,
          createUserContext(),
          input,
        ),
      ).rejects.toThrow(ConflictException);
    });

    it("reads an authorized submission from another team when that team is selected", async () => {
      expect(submissionMatrix.releaseId).toBe(submissionMatrix.revisionId);
      expect(submissionMatrix.lifecycle).toBe("in_review");
      expect(submissionMatrix.submissionStatus).toBe("pending");
      const lifecycle = createLifecycle();
      const expected = {
        submission_id: submissionMatrix.submissionId,
        skill_id: submissionMatrix.skillId,
        revision_id: submissionMatrix.releaseId,
        scope: submissionMatrix.scope,
        status: submissionMatrix.submissionStatus,
        owner_id: submissionMatrix.otherTeamId,
        team_id: submissionMatrix.otherTeamId,
        tenant_id: submissionMatrix.tenantId,
        version: "1.0",
      };
      lifecycle.getSubmission.mockResolvedValue(expected);
      repository.get.mockResolvedValue(
        sharedDraft({
          id: submissionMatrix.skillId,
          team_id: submissionMatrix.otherTeamId,
          tenant_id: submissionMatrix.tenantId,
          maintainer_grants: [{ user_id: TEST_USER_ID, revoked_at: null }],
        }),
      );
      const submissionService = await createSubmissionService(lifecycle);
      const actor = createUserContext({
        tenantId: submissionMatrix.tenantId,
        teamId: submissionMatrix.selectedTeamId,
        activeTeamId: submissionMatrix.otherTeamId,
        teamIds: [
          submissionMatrix.selectedTeamId,
          submissionMatrix.otherTeamId,
        ],
      });

      await expect(
        submissionService.getSubmission(
          submissionMatrix.skillId,
          actor,
          submissionMatrix.submissionId,
        ),
      ).resolves.toEqual(expected);
      expect(lifecycle.getSubmission).toHaveBeenCalledWith(
        submissionMatrix.skillId,
        submissionMatrix.submissionId,
      );
    });

    it("rejects a team write when the selected team differs from the skill container", async () => {
      const lifecycle = createLifecycle();
      repository.get.mockResolvedValue(
        sharedDraft({
          id: submissionMatrix.skillId,
          team_id: submissionMatrix.otherTeamId,
          tenant_id: submissionMatrix.tenantId,
          maintainer_grants: [{ user_id: TEST_USER_ID, revoked_at: null }],
        }),
      );
      const submissionService = await createSubmissionService(lifecycle);
      const actor = createUserContext({
        tenantId: submissionMatrix.tenantId,
        teamId: submissionMatrix.selectedTeamId,
        activeTeamId: submissionMatrix.selectedTeamId,
        teamIds: [
          submissionMatrix.selectedTeamId,
          submissionMatrix.otherTeamId,
        ],
      });

      await expect(
        submissionService.submitForReview(submissionMatrix.skillId, actor, {
          revisionId: submissionMatrix.releaseId,
          scope: submissionMatrix.scope,
          tenantId: submissionMatrix.tenantId,
          teamId: submissionMatrix.otherTeamId,
        }),
      ).rejects.toThrow(BadRequestException);
      expect(lifecycle.createSubmission).not.toHaveBeenCalled();
    });

    it("reads a decided submission for its submitter and exposes the decision metadata", async () => {
      const lifecycle = createLifecycle();
      const expected = {
        submission_id: "submission-1",
        skill_id: TEST_SKILL_ID,
        revision_id: "revision-1",
        scope: "team",
        status: "rejected",
        submitter_id: TEST_USER_ID,
        decided_by: "reviewer-1",
        decided_at: new Date("2026-08-20T11:00:00.000Z"),
        decision_comment: "Needs changes",
      };
      lifecycle.getSubmission.mockResolvedValue(expected);
      repository.get.mockResolvedValue(sharedDraft({ maintainer_grants: [] }));
      const submissionService = await createSubmissionService(lifecycle);

      await expect(
        submissionService.getSubmission(
          TEST_SKILL_ID,
          createUserContext(),
          "submission-1",
        ),
      ).resolves.toEqual(expected);
      expect(lifecycle.getSubmission).toHaveBeenCalledWith(
        TEST_SKILL_ID,
        "submission-1",
      );
    });

    it("returns an explicit 404 while a submission is still pending", async () => {
      const lifecycle = createLifecycle();
      lifecycle.getSubmission.mockResolvedValue({
        submission_id: "submission-1",
        skill_id: TEST_SKILL_ID,
        submitter_id: TEST_USER_ID,
        status: SkillSubmissionStatus.PENDING,
      });
      repository.get.mockResolvedValue(sharedDraft());
      const submissionService = await createSubmissionService(lifecycle);

      await expect(
        submissionService.getSubmissionDecision(
          TEST_SKILL_ID,
          "submission-1",
          createUserContext(),
        ),
      ).rejects.toThrow(new NotFoundException("Decision not found"));
    });

    it("accepts approved/rejected decision values and requires a non-empty comment", async () => {
      const lifecycle = createLifecycle();
      lifecycle.getSubmissionById.mockResolvedValue({
        submission_id: "submission-1",
        skill_id: TEST_SKILL_ID,
        status: SkillSubmissionStatus.PENDING,
        lifecycle_status: SkillLifecycleStatus.IN_REVIEW,
      });
      lifecycle.decideSubmission.mockResolvedValue({ result: "approved" });
      repository.get.mockResolvedValue(sharedDraft());
      const submissionService = await createSubmissionService(lifecycle);

      await expect(
        submissionService.decideSubmission(
          "submission-1",
          createUserContext(),
          {
            decision: "approved",
            comment: "Approved for internal release",
          },
        ),
      ).resolves.toEqual({ result: "approved" });
      expect(lifecycle.decideSubmission).toHaveBeenCalledWith(
        "submission-1",
        TEST_USER_ID,
        { decision: "approve", comment: "Approved for internal release" },
      );

      await expect(
        submissionService.decideSubmission(
          "submission-1",
          createUserContext(),
          {
            decision: "rejected",
            comment: "   ",
          },
        ),
      ).rejects.toThrow(UnprocessableEntityException);
      expect(lifecycle.decideSubmission).toHaveBeenCalledTimes(1);
    });

    it.each([
      [
        "membership-only",
        sharedDraft({ maintainer_grants: [] }),
        createUserContext(),
      ],
      [
        "cross-team",
        sharedDraft({
          team_id: "other-team",
          maintainer_grants: [{ user_id: TEST_USER_ID, revoked_at: null }],
        }),
        createUserContext(),
      ],
      [
        "cross-tenant",
        sharedDraft({
          tenant_id: "other-tenant",
          maintainer_grants: [{ user_id: TEST_USER_ID, revoked_at: null }],
        }),
        createUserContext(),
      ],
    ])(
      "returns the same not-found result for %s submission reads",
      async (_label, skill, actor) => {
        const lifecycle = createLifecycle();
        lifecycle.getSubmission.mockResolvedValue({
          submission_id: "submission-1",
          skill_id: TEST_SKILL_ID,
          submitter_id: "other-user",
        });
        repository.get.mockResolvedValue(skill);
        const submissionService = await createSubmissionService(lifecycle);

        await expect(
          submissionService.getSubmission(TEST_SKILL_ID, actor, "submission-1"),
        ).rejects.toThrow(new NotFoundException("Submission not found"));
      },
    );

    it("uses the same not-found result for an unknown skill or submission", async () => {
      const lifecycle = createLifecycle();
      const submissionService = await createSubmissionService(lifecycle);
      repository.get.mockResolvedValue(null);
      await expect(
        submissionService.getSubmission(
          "missing-skill",
          createUserContext(),
          "missing-submission",
        ),
      ).rejects.toThrow(new NotFoundException("Submission not found"));

      repository.get.mockResolvedValue(sharedDraft());
      lifecycle.getSubmission.mockResolvedValue(null);
      await expect(
        submissionService.getSubmission(
          TEST_SKILL_ID,
          createUserContext(),
          "missing-submission",
        ),
      ).rejects.toThrow(new NotFoundException("Submission not found"));
    });
  });

  describe("administrative lifecycle transitions", () => {
    const publishedSkill = (overrides: Record<string, unknown> = {}) =>
      createMockSkill({
        scope: PrismaSkillScope.team,
        tenant_id: TEST_TENANT_ID,
        team_id: TEST_TEAM_ID,
        approved_revision_id: "release-1",
        approved_revision: { id: "release-1", status: "approved" },
        maintainer_grants: [{ user_id: TEST_USER_ID, revoked_at: null }],
        ...overrides,
      });

    const createLifecycleService = async () => {
      const governance = {
        assertCanManageLifecycle: jest.fn().mockResolvedValue(undefined),
      };
      const module = await Test.createTestingModule({
        providers: [
          SkillsService,
          { provide: SkillsRepository, useValue: repository },
          { provide: PermissionsService, useValue: permissions },
          { provide: GovernanceAuthorizationService, useValue: governance },
        ],
      }).compile();
      return { service: module.get(SkillsService), governance };
    };

    it.each([
      ["archive", "archived"],
      ["revoke", "revoked"],
    ] as const)(
      "transitions a published skill to %s with a mandatory reason",
      async (operation, state) => {
        repository.get.mockResolvedValue(publishedSkill());
        repository.transitionLifecycle = jest.fn().mockResolvedValue({
          skill_id: TEST_SKILL_ID,
          previous_state: "published",
          state,
          actor_id: TEST_USER_ID,
          reason: "Compromised release",
          timestamp: new Date("2026-09-01T12:00:00.000Z"),
        });
        const { service: lifecycleService, governance } =
          await createLifecycleService();

        await expect(
          lifecycleService[operation](TEST_SKILL_ID, createUserContext(), {
            reason: "Compromised release",
          }),
        ).resolves.toEqual(
          expect.objectContaining({
            previous_state: "published",
            state,
            actor_id: TEST_USER_ID,
            reason: "Compromised release",
          }),
        );
        expect(governance.assertCanManageLifecycle).toHaveBeenCalledWith(
          expect.objectContaining({
            id: TEST_SKILL_ID,
            approved_revision_id: "release-1",
          }),
          createUserContext(),
        );
        expect(repository.transitionLifecycle).toHaveBeenCalledWith(
          TEST_SKILL_ID,
          TEST_USER_ID,
          state,
          "Compromised release",
          TEST_TENANT_ID,
        );
      },
    );

    it("rejects an empty administrative reason before authorization or persistence", async () => {
      repository.transitionLifecycle = jest.fn();
      const { service: lifecycleService, governance } =
        await createLifecycleService();

      await expect(
        lifecycleService.revoke(TEST_SKILL_ID, createUserContext(), {
          reason: "   ",
        }),
      ).rejects.toThrow(UnprocessableEntityException);
      expect(repository.get).not.toHaveBeenCalled();
      expect(governance.assertCanManageLifecycle).not.toHaveBeenCalled();
      expect(repository.transitionLifecycle).not.toHaveBeenCalled();
    });

    it("does not mutate an already inactive skill", async () => {
      repository.get.mockResolvedValue(publishedSkill({ is_active: false }));
      repository.transitionLifecycle = jest.fn();
      const { service: lifecycleService } = await createLifecycleService();

      await expect(
        lifecycleService.archive(TEST_SKILL_ID, createUserContext(), {
          reason: "Obsolete",
        }),
      ).rejects.toThrow(ConflictException);
      expect(repository.transitionLifecycle).not.toHaveBeenCalled();
    });

    it.each(["archive", "revoke"] as const)(
      "rejects personal owner %s without a lifecycle transition",
      async (operation) => {
        const personalPublished = publishedSkill({
          scope: PrismaSkillScope.personal,
          tenant_id: null,
          team_id: null,
          author_id: TEST_USER_ID,
        });
        repository.get.mockResolvedValue(personalPublished);
        repository.transitionLifecycle = jest.fn();
        const governance = new GovernanceAuthorizationService(
          repository as unknown as SkillsRepository,
          permissions as unknown as PermissionsService,
        );
        const lifecycleService = new SkillsService(
          repository as unknown as SkillsRepository,
          undefined,
          permissions as unknown as PermissionsService,
          governance,
        );

        await expect(
          lifecycleService[operation](
            TEST_SKILL_ID,
            createUserContext({
              tenantId: null,
              teamId: null,
              activeTeamId: null,
            }),
            { reason: "Owner request" },
          ),
        ).rejects.toBeInstanceOf(GovernanceAuthorizationError);
        expect(repository.transitionLifecycle).not.toHaveBeenCalled();
      },
    );

    it("permits lifecycle history for an explicitly granted authorized other team without permitting a cross-team write", async () => {
      const otherTeamSkill = publishedSkill({
        team_id: "other-team",
        maintainer_grants: [{ user_id: TEST_USER_ID, revoked_at: null }],
      });
      repository.get.mockResolvedValue(otherTeamSkill);
      repository.transitionLifecycle = jest.fn();
      repository.getLifecycleTransition.mockResolvedValue({
        skill_id: TEST_SKILL_ID,
        previous_state: "published",
        state: "archived",
        actor_id: "admin",
        resource: `skills/${TEST_SKILL_ID}`,
        reason: "Obsolete",
        timestamp: new Date(),
      });
      const actor = createUserContext({
        activeTeamId: TEST_TEAM_ID,
        teamIds: [TEST_TEAM_ID, "other-team"],
        authorizedTeamIds: [TEST_TEAM_ID, "other-team"],
      });
      await expect(service.getLifecycle(TEST_SKILL_ID, actor)).resolves.toEqual(
        expect.objectContaining({ state: "archived" }),
      );
      await expect(
        service.archive(TEST_SKILL_ID, actor, { reason: "wrong team" }),
      ).rejects.toThrow(BadRequestException);
      expect(repository.transitionLifecycle).not.toHaveBeenCalled();
    });

    it("permits an explicit organization maintainer lifecycle read and denies a tenant mismatch", async () => {
      const organizationSkill = publishedSkill({
        scope: PrismaSkillScope.organization,
        team_id: null,
        maintainer_grants: [{ user_id: TEST_USER_ID, revoked_at: null }],
      });
      repository.get.mockResolvedValue(organizationSkill);
      repository.getLifecycleTransition.mockResolvedValue({
        skill_id: TEST_SKILL_ID,
        previous_state: "published",
        state: "revoked",
        actor_id: "admin",
        resource: `skills/${TEST_SKILL_ID}`,
        reason: "Compromised",
        timestamp: new Date(),
      });
      await expect(
        service.getLifecycle(
          TEST_SKILL_ID,
          createUserContext({ teamId: null, activeTeamId: null, teamIds: [] }),
        ),
      ).resolves.toEqual(expect.objectContaining({ state: "revoked" }));
      await expect(
        service.getLifecycle(
          TEST_SKILL_ID,
          createUserContext({ tenantId: "other-tenant" }),
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it.each([
      ["membership-only", []],
      ["revoked-grant", [{ user_id: TEST_USER_ID, revoked_at: new Date() }]],
    ])(
      "denies %s lifecycle history without disclosure",
      async (_label, grants) => {
        repository.get.mockResolvedValue(
          publishedSkill({ maintainer_grants: grants }),
        );
        await expect(
          service.getLifecycle(TEST_SKILL_ID, createUserContext()),
        ).rejects.toThrow(ForbiddenException);
        expect(repository.getLifecycleTransition).not.toHaveBeenCalled();
      },
    );

    it("does not allow content updates to bypass a lifecycle transition or republish an inactive skill", async () => {
      repository.get.mockResolvedValue(publishedSkill({ is_active: false }));

      await expect(
        service.update(TEST_SKILL_ID, createUserContext(), { is_active: true }),
      ).rejects.toThrow(BadRequestException);
      expect(repository.update).not.toHaveBeenCalled();
    });
  });

  describe("importFromFile", () => {
    it.each([
      ["empty content", { path: "SKILL.md", content: "   " }],
      ["unsupported format", { path: "SKILL.json", content: "{}" }],
      ["path traversal", { path: "../SKILL.md", content: "# Skill" }],
    ])(
      "rejects %s deterministically without persistence",
      async (_label, item) => {
        await expect(
          service.importFromFile(
            createUserContext(),
            createImportFileDto([item]),
          ),
        ).rejects.toThrow(BadRequestException);
        expect(repository.create).not.toHaveBeenCalled();
        expect(repository.createMany).not.toHaveBeenCalled();
      },
    );

    it("rejects malformed frontmatter before persistence", async () => {
      await expect(
        service.importFromFile(createUserContext(), {
          files: [
            {
              path: "SKILL.md",
              content: "---\nname: Broken\n# missing closing fence",
            },
          ],
        } as ImportFileSkillsDto),
      ).rejects.toThrow(BadRequestException);
      expect(repository.create).not.toHaveBeenCalled();
      expect(repository.createMany).not.toHaveBeenCalled();
    });

    it("rejects oversized content before persistence", async () => {
      await expect(
        service.importFromFile(
          createUserContext(),
          createImportFileDto([
            { path: "SKILL.md", content: "x".repeat(1024 * 1024 + 1) },
          ]),
        ),
      ).rejects.toThrow(BadRequestException);
      expect(repository.create).not.toHaveBeenCalled();
    });

    it("denies file import before either persistence seam when central create authorization rejects", async () => {
      const governance = {
        assert: jest.fn().mockRejectedValue(new ForbiddenException("denied")),
      };
      const deniedService = new SkillsService(
        repository as unknown as SkillsRepository,
        undefined,
        permissions as unknown as PermissionsService,
        governance as unknown as GovernanceAuthorizationService,
      );

      await expect(
        deniedService.importFromFile(
          createUserContext(),
          createImportFileDto([
            { path: "SKILL.md", content: "# Skill" },
            { path: "skills/second.md", content: "# Second" },
          ]),
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(governance.assert).toHaveBeenCalled();
      expect(repository.create).not.toHaveBeenCalled();
      expect(repository.createMany).not.toHaveBeenCalled();
    });

    it("imports a valid batch as personal drafts with local-file origin", async () => {
      repository.createMany.mockResolvedValue([
        { id: "file-1", scope: "personal", lifecycle_status: "draft" },
        { id: "file-2", scope: "personal", lifecycle_status: "draft" },
      ]);

      const result = await service.importFromFile(
        createUserContext(),
        createImportFileDto([
          { path: "skills/first.md", content: "# First" },
          { path: "SKILL.md", content: "---\nname: Second\n---\n# Body" },
        ]),
      );

      expect(result).toHaveLength(2);
      expect(repository.createMany).toHaveBeenCalledWith(
        TEST_USER_ID,
        {
          scope: "personal",
          ownerId: TEST_USER_ID,
          tenantId: null,
          teamId: null,
        },
        expect.arrayContaining([
          expect.objectContaining({
            origin_kind: "local_file",
            source_path: "skills/first.md",
          }),
          expect.objectContaining({
            origin_kind: "local_file",
            source_path: "SKILL.md",
          }),
        ]),
        expect.any(Function),
      );
    });
  });
});

describe("SkillsService revision allocation conflict mapping", () => {
  it("maps injected P2002 from createRevision to a deterministic ConflictException without follow-on mutation", async () => {
    const repository = {
      get: jest.fn().mockResolvedValue({
        id: "skill-1",
        scope: "personal",
        author_id: "actor-1",
        tenant_id: null,
        team_id: null,
      }),
      update: jest.fn(),
    };
    const lifecycle = {
      createRevision: jest.fn().mockRejectedValue({ code: "P2002" }),
    };
    const governance = { assert: jest.fn().mockResolvedValue(undefined) };
    const service = new SkillsService(
      repository as unknown as SkillsRepository,
      lifecycle as unknown as SkillLifecycleRepository,
      undefined,
      governance as unknown as GovernanceAuthorizationService,
    );
    const user = {
      userId: "actor-1",
      tenantId: null,
      teamId: null,
      permissions: [],
    };

    await expect(
      service.createRevision("skill-1", user, { content: "# next" }),
    ).rejects.toEqual(
      expect.objectContaining({
        name: "ConflictException",
        message:
          "A skill revision with this version already exists; retry the request",
      }),
    );
    expect(lifecycle.createRevision).toHaveBeenCalledTimes(1);
    expect(repository.update).not.toHaveBeenCalled();
  });
});

// TEMA-2240 elevated release actions intentionally use the production governance evaluator.
describe("SkillsService TEMA-2240 elevated release governance and blocked lifecycle", () => {
  type Scenario = {
    manage?: boolean;
    ownerIds?: string[];
    editorIds?: string[];
    skill?: Record<string, unknown>;
  };

  const createScenario = (scenario: Scenario = {}) => {
    const skill = {
      id: "skill-1",
      scope: PrismaSkillScope.team,
      tenant_id: "tenant-1",
      team_id: "team-1",
      author_id: "historical-author",
      is_active: true,
      approved_revision_id: "approved-1",
      approved_revision: {
        id: "approved-1",
        status: SkillLifecycleStatus.APPROVED,
      },
      revisions: [
        {
          id: "draft-1",
          status: SkillLifecycleStatus.DRAFT,
          name: "Draft",
          description: null,
          content: "# Draft",
        },
      ],
      ...scenario.skill,
    };
    const repository = {
      get: jest.fn().mockResolvedValue(skill),
      update: jest.fn(),
      discardDraft: jest.fn(),
      canDiscardDraft: jest.fn().mockResolvedValue(false),
      isSkillContainerOwner: jest.fn(
        async (_resource: unknown, userId: string) =>
          scenario.ownerIds?.includes(userId) ?? false,
      ),
      findActiveEditorGrant: jest.fn(
        async (_skillId: string, userId: string) =>
          scenario.editorIds?.includes(userId)
            ? { id: `grant-${userId}`, user_id: userId, revoked_at: null }
            : null,
      ),
    };
    const lifecycle = {
      createRevision: jest.fn().mockResolvedValue({
        id: "draft-2",
        status: SkillLifecycleStatus.DRAFT,
      }),
      publishRevision: jest.fn().mockResolvedValue({
        id: "draft-1",
        status: SkillLifecycleStatus.APPROVED,
      }),
      transitionRevisionLifecycle: jest
        .fn()
        .mockResolvedValue({ id: "approved-1" }),
      getRevision: jest.fn().mockResolvedValue({
        id: "draft-1",
        skill_id: "skill-1",
        status: SkillLifecycleStatus.DRAFT,
      }),
      createSubmission: jest.fn().mockResolvedValue({
        submission_id: "submission-1",
        status: SkillSubmissionStatus.PENDING,
      }),
      getSubmissionById: jest.fn().mockResolvedValue({
        submission_id: "submission-1",
        skill_id: "skill-1",
        revision_id: "draft-1",
        status: SkillSubmissionStatus.PENDING,
        lifecycle_status: SkillLifecycleStatus.IN_REVIEW,
      }),
      getPendingSubmissionForRevision: jest
        .fn()
        .mockResolvedValue({ submission_id: "submission-1" }),
      decideSubmission: jest
        .fn()
        .mockResolvedValue({ result: "approved", release_id: "draft-1" }),
      reopenRevision: jest.fn().mockResolvedValue({
        id: "draft-2",
        status: SkillLifecycleStatus.DRAFT,
      }),
      hasLifecycleArtifacts: jest.fn().mockResolvedValue(true),
      updateSkillWithDraft: jest.fn().mockResolvedValue({ id: "skill-1" }),
    };
    const permissions = {
      hasPermission: jest.fn().mockResolvedValue(scenario.manage ?? false),
    };
    const governance = new GovernanceAuthorizationService(
      repository as unknown as SkillsRepository,
      permissions as unknown as PermissionsService,
    );
    return {
      service: new SkillsService(
        repository as unknown as SkillsRepository,
        lifecycle as unknown as SkillLifecycleRepository,
        permissions as unknown as PermissionsService,
        governance,
      ),
      lifecycle,
      repository,
    };
  };

  const user = (userId: string, overrides: Record<string, unknown> = {}) => ({
    userId,
    tenantId: "tenant-1",
    teamId: "team-1",
    activeTeamId: "team-1",
    authorizedTeamIds: ["team-1"],
    permissions: [],
    ...overrides,
  });

  const invoke = {
    publish: (service: SkillsService, actor: ReturnType<typeof user>) =>
      service.publishRevision("skill-1", actor, {
        revisionId: "draft-1",
        version: "2.0.0",
        changelog: "Release notes",
      }),
    deprecate: (service: SkillsService, actor: ReturnType<typeof user>) =>
      service.deprecateRevision("skill-1", "approved-1", actor, {
        reason: "Superseded",
      }),
    revoke: (service: SkillsService, actor: ReturnType<typeof user>) =>
      service.revokeRevision("skill-1", "approved-1", actor, {
        reason: "Compromised",
      }),
  };

  it.each(["publish", "deprecate", "revoke"] as const)(
    "permits skills:manage to %s within the selected tenant/team",
    async (action) => {
      const { service, lifecycle } = createScenario({ manage: true });

      await expect(
        invoke[action](service, user("manager-1")),
      ).resolves.toBeDefined();

      if (action === "publish") {
        expect(lifecycle.publishRevision).toHaveBeenCalledWith(
          "skill-1",
          "draft-1",
          "manager-1",
          expect.objectContaining({
            version: "2.0.0",
            changelog: "Release notes",
          }),
        );
      } else {
        expect(lifecycle.transitionRevisionLifecycle).toHaveBeenCalledWith(
          "skill-1",
          "approved-1",
          "manager-1",
          action === "deprecate"
            ? SkillLifecycleStatus.DEPRECATED
            : SkillLifecycleStatus.REVOKED,
          action === "deprecate" ? "Superseded" : "Compromised",
        );
      }
    },
  );

  const deniedActors: Array<[string, Scenario, ReturnType<typeof user>]> = [
    ["container owner", { ownerIds: ["owner-1"] }, user("owner-1")],
    [
      "historical author",
      { skill: { author_id: "author-1" } },
      user("author-1"),
    ],
    ["active editor", { editorIds: ["editor-1"] }, user("editor-1")],
    ["ordinary member", {}, user("member-1")],
    [
      "wrong selected team",
      {},
      user("member-1", {
        teamId: "team-2",
        activeTeamId: "team-2",
        authorizedTeamIds: ["team-1", "team-2"],
      }),
    ],
    ["cross-tenant actor", {}, user("member-1", { tenantId: "tenant-2" })],
    [
      "marketplace resource",
      { skill: { scope: PrismaSkillScope.marketplace } },
      user("member-1"),
    ],
    [
      "personal resource",
      {
        skill: {
          scope: PrismaSkillScope.personal,
          tenant_id: null,
          team_id: null,
          author_id: "member-1",
        },
      },
      user("member-1", {
        tenantId: null,
        teamId: null,
        activeTeamId: null,
        authorizedTeamIds: [],
      }),
    ],
    [
      "inactive resource",
      { manage: true, skill: { is_active: false } },
      user("manager-1"),
    ],
  ];

  it.each(deniedActors)(
    "denies %s for every elevated release action before lifecycle mutation",
    async (_label, scenario, actor) => {
      for (const action of ["publish", "deprecate", "revoke"] as const) {
        const { service, lifecycle } = createScenario(scenario);

        await expect(invoke[action](service, actor)).rejects.toThrow();
        expect(lifecycle.publishRevision).not.toHaveBeenCalled();
        expect(lifecycle.transitionRevisionLifecycle).not.toHaveBeenCalled();
      }
    },
  );

  it.each([SkillLifecycleStatus.DEPRECATED, SkillLifecycleStatus.REVOKED])(
    "blocks PATCH, DELETE, and publish after a %s current release without mutation",
    async (status) => {
      const scenario: Scenario = {
        manage: true,
        ownerIds: ["owner-1"],
        skill: { approved_revision: { id: "approved-1", status } },
      };
      const { service, lifecycle, repository } = createScenario(scenario);

      await expect(invoke.publish(service, user("manager-1"))).rejects.toThrow(
        ConflictException,
      );
      await expect(
        service.update("skill-1", user("owner-1"), {
          name: "No draft from blocked release",
        }),
      ).rejects.toThrow(ConflictException);
      await expect(
        service.delete("skill-1", user("manager-1")),
      ).rejects.toThrow(ConflictException);

      expect(lifecycle.publishRevision).not.toHaveBeenCalled();
      expect(lifecycle.updateSkillWithDraft).not.toHaveBeenCalled();
      expect(repository.update).not.toHaveBeenCalled();
      expect(repository.discardDraft).not.toHaveBeenCalled();
    },
  );

  it.each([SkillLifecycleStatus.DEPRECATED, SkillLifecycleStatus.REVOKED])(
    "blocks every legacy draft/submit/decision route around a %s current pointer without mutation",
    async (status) => {
      const { service, lifecycle, repository } = createScenario({
        manage: true,
        ownerIds: ["manager-1"],
        skill: { approved_revision: { id: "approved-1", status } },
      });
      const actor = user("manager-1");
      const submitInput = {
        revisionId: "draft-1",
        scope: "team" as const,
        tenantId: "tenant-1",
        teamId: "team-1",
      };

      await expect(
        service.createRevision("skill-1", actor, { content: "# bypass" }),
      ).rejects.toThrow(ConflictException);
      await expect(
        service.submitForReview("skill-1", actor, submitInput),
      ).rejects.toThrow(ConflictException);
      await expect(
        service.submitRevision("skill-1", "draft-1", actor),
      ).rejects.toThrow(ConflictException);
      await expect(
        service.decideSubmission("submission-1", actor, {
          decision: ReviewDecision.APPROVE,
          comment: "Attempted bypass",
          version: "2.0.0",
        }),
      ).rejects.toThrow(ConflictException);
      await expect(
        service.reviewRevision("skill-1", "draft-1", actor, {
          decision: ReviewDecision.APPROVE,
          reason: "Attempted bypass",
          version: "2.0.0",
        }),
      ).rejects.toThrow(ConflictException);
      await expect(
        service.reopenRevision("skill-1", "draft-1", actor),
      ).rejects.toThrow(ConflictException);

      expect(lifecycle.createRevision).not.toHaveBeenCalled();
      expect(lifecycle.createSubmission).not.toHaveBeenCalled();
      expect(lifecycle.decideSubmission).not.toHaveBeenCalled();
      expect(lifecycle.reopenRevision).not.toHaveBeenCalled();
      expect(lifecycle.updateSkillWithDraft).not.toHaveBeenCalled();
      expect(repository.update).not.toHaveBeenCalled();
      expect(repository.discardDraft).not.toHaveBeenCalled();
    },
  );

  const blockedWriteOperations = (
    service: SkillsService,
    actor: ReturnType<typeof user>,
  ) => [
    () => service.createRevision("skill-1", actor, { content: "# bypass" }),
    () =>
      service.publishRevision("skill-1", actor, {
        revisionId: "draft-1",
        version: "2.0.0",
        changelog: "Attempted bypass",
      }),
    () =>
      service.submitForReview("skill-1", actor, {
        revisionId: "draft-1",
        scope: "team",
        tenantId: "tenant-1",
        teamId: "team-1",
      }),
    () => service.submitRevision("skill-1", "draft-1", actor),
    () =>
      service.decideSubmission("submission-1", actor, {
        decision: ReviewDecision.APPROVE,
        comment: "Attempted bypass",
        version: "2.0.0",
      }),
    () =>
      service.reviewRevision("skill-1", "draft-1", actor, {
        decision: ReviewDecision.APPROVE,
        reason: "Attempted bypass",
        version: "2.0.0",
      }),
    () => service.reopenRevision("skill-1", "draft-1", actor),
    () => service.update("skill-1", actor, { name: "Attempted bypass" }),
    () => service.delete("skill-1", actor),
  ];

  const captureError = async (
    operation: () => Promise<unknown>,
  ): Promise<Error> => {
    try {
      await operation();
      throw new Error("Expected an authorization failure");
    } catch (error) {
      return error as Error;
    }
  };

  const unauthorizedActors: Array<[string, ReturnType<typeof user>]> = [
    [
      "wrong selected team",
      user("member-1", {
        teamId: "team-2",
        activeTeamId: "team-2",
        authorizedTeamIds: ["team-1", "team-2"],
      }),
    ],
    ["cross-tenant actor", user("member-1", { tenantId: "tenant-2" })],
    ["ordinary member", user("member-1")],
  ];

  it.each(
    unauthorizedActors.flatMap(
      ([label, actor]) =>
        [
          [label, SkillLifecycleStatus.DEPRECATED, actor],
          [label, SkillLifecycleStatus.REVOKED, actor],
        ] as const,
    ),
  )(
    "returns the normal non-disclosing denial for %s against a %s current release before any write seam",
    async (_label, blockedStatus, actor) => {
      const normal = createScenario();
      const blocked = createScenario({
        skill: {
          approved_revision: { id: "approved-1", status: blockedStatus },
        },
      });
      const normalOperations = blockedWriteOperations(normal.service, actor);
      const blockedOperations = blockedWriteOperations(blocked.service, actor);

      for (let index = 0; index < blockedOperations.length; index++) {
        const normalError = await captureError(normalOperations[index]);
        const blockedError = await captureError(blockedOperations[index]);
        expect(blockedError.constructor).toBe(normalError.constructor);
        expect(blockedError.message).toBe(normalError.message);
        expect(blockedError).not.toBeInstanceOf(ConflictException);
        expect(blockedError.message).not.toContain("Deprecated or revoked");
      }

      expect(blocked.lifecycle.createRevision).not.toHaveBeenCalled();
      expect(blocked.lifecycle.publishRevision).not.toHaveBeenCalled();
      expect(blocked.lifecycle.createSubmission).not.toHaveBeenCalled();
      expect(blocked.lifecycle.decideSubmission).not.toHaveBeenCalled();
      expect(blocked.lifecycle.reopenRevision).not.toHaveBeenCalled();
      expect(blocked.lifecycle.updateSkillWithDraft).not.toHaveBeenCalled();
      expect(blocked.repository.update).not.toHaveBeenCalled();
      expect(blocked.repository.discardDraft).not.toHaveBeenCalled();
    },
  );

  it("serializes release capabilities from the same API authority used by lifecycle mutations", async () => {
    const authorized = createScenario({
      manage: true,
      ownerIds: ["manager-1"],
    });
    const denied = createScenario();

    const allowedPayload = await authorized.service.get(
      "skill-1",
      user("manager-1"),
    );
    const deniedPayload = await denied.service.get("skill-1", user("member-1"));

    expect(allowedPayload.capabilities).toEqual({
      edit: true,
      delete: false,
      trash: true,
      toggle: true,
      fork: true,
      decide: false,
      manageGrants: true,
      readLifecycleHistory: true,
      createRelease: true,
      publishRelease: true,
      deprecateRelease: true,
      revokeRelease: true,
      export: true,
      distribute: false,
      install: true,
      rollback: false,
    });
    expect(deniedPayload.capabilities).toEqual({
      edit: false,
      delete: false,
      trash: false,
      toggle: false,
      fork: true,
      decide: false,
      manageGrants: false,
      readLifecycleHistory: false,
      createRelease: false,
      publishRelease: false,
      deprecateRelease: false,
      revokeRelease: false,
      export: true,
      distribute: false,
      install: true,
      rollback: false,
    });
  });

  describe("capabilities.install is the INSTALL decision, independent of distribute (AC-21)", () => {
    const approvedWithArtifact = {
      id: "approved-1",
      status: SkillLifecycleStatus.APPROVED,
      artifact: { package_digest: "a".repeat(64), validation_result: { valid: true } },
    };
    const project = (
      scenario: Parameters<typeof createScenario>[0],
      actor: ReturnType<typeof user>,
    ) => {
      const { service, repository } = createScenario(scenario);
      return repository.get().then((record: unknown) =>
        (service as unknown as {
          projectSkillDetail: (skill: unknown, caller: unknown) => Promise<{ capabilities: { install: boolean; distribute: boolean } }>;
        }).projectSkillDetail(record, actor),
      );
    };

    it("keeps distribute for an owner unchanged and install true", async () => {
      const { capabilities } = await project(
        { ownerIds: ["owner-1"], skill: { approved_revision: approvedWithArtifact } },
        user("owner-1"),
      );
      expect(capabilities).toEqual(expect.objectContaining({ distribute: true, install: true }));
    });

    it("grants install but not distribute to a plain member (install does not depend on distribute)", async () => {
      const { capabilities } = await project(
        { skill: { approved_revision: approvedWithArtifact } },
        user("member-1"),
      );
      expect(capabilities).toEqual(expect.objectContaining({ distribute: false, install: true }));
    });

    it.each([
      ["an inactive skill", { is_active: false }, user("owner-1")],
      ["a viewer outside the team of a team skill", {}, user("owner-1", { authorizedTeamIds: ["team-9"] })],
      ["a viewer of another tenant", {}, user("owner-1", { tenantId: "tenant-2" })],
      [
        "a personal skill the caller did not author",
        { scope: PrismaSkillScope.personal, tenant_id: null, team_id: null, author_id: "someone-else" },
        user("owner-1"),
      ],
    ])("returns install false for %s even when the caller holds distribute-grade authority", async (_name, skill, actor) => {
      const { capabilities } = await project(
        { ownerIds: ["owner-1"], manage: true, skill: { approved_revision: approvedWithArtifact, ...skill } },
        actor,
      );
      expect(capabilities.install).toBe(false);
    });
  });

  it("projects capabilities.install from the INSTALL predicate, independent of the active team (AC-21)", async () => {
    const member = createScenario();
    const noActiveTeam = { ...user("member-1"), teamId: null, activeTeamId: null };

    const memberPayload = await member.service.get("skill-1", noActiveTeam);
    expect(memberPayload.capabilities).toEqual(expect.objectContaining({ install: true, distribute: false }));
  });
});

describe("canonical release API projection", () => {
  it("uses the same typed artifact metadata in authorized list and detail releases", async () => {
    const skill = {
      id: "skill-1",
      scope: "personal",
      author_id: "user-1",
      tenant_id: null,
      team_id: null,
      name: "Release",
      description: "release",
      content: "# body",
      version: "1.2.3",
      category: "other",
      supported_agents: [],
      is_active: true,
      approved_revision_id: "revision-1",
      maintainer_grants: [],
      revisions: [],
      approved_revision: {
        id: "revision-1",
        status: "approved",
        name: "Release",
        description: "release",
        content: "# body",
        version: "1.2.3",
        supported_agents: [],
        artifact: {
          revision_id: "revision-1",
          package_digest: "a".repeat(64),
          origin: { url: "https://example.test/skill" },
          license: "MIT",
          compatibility: { agents: ["pi"] },
        },
      },
    };
    const repository = {
      list: jest
        .fn()
        .mockResolvedValue({ data: [skill], total: 1, limit: 20, offset: 0 }),
      get: jest.fn().mockResolvedValue(skill),
    } as unknown as SkillsRepository;
    const service = new SkillsService(repository);
    const actor = {
      userId: "user-1",
      tenantId: null,
      teamId: null,
      permissions: [],
    };

    const listed = await service.list(actor, {
      limit: 20,
      offset: 0,
      officialOnly: true,
    });
    const detail = await service.get("skill-1", actor);
    const expected = {
      release_id: "revision-1",
      version: "1.2.3",
      canonical_hash: "a".repeat(64),
      origin: { url: "https://example.test/skill" },
      license: "MIT",
      compatibility: { agents: ["pi"] },
      container: { type: "personal", id: "user-1" },
    };
    expect((listed.data[0] as unknown as { release: unknown }).release).toEqual(
      expect.objectContaining(expected),
    );
    expect(detail.release).toEqual(expect.objectContaining(expected));
  });
});

describe("canonical package provenance boundary", () => {
  it("discards forged package origin and preserves absence for an unresolved manual create", async () => {
    const repository = {
      create: jest.fn().mockResolvedValue({ id: "skill-1" }),
      get: jest.fn().mockResolvedValue(null),
    };
    const service = new SkillsService(
      repository as unknown as SkillsRepository,
      undefined,
      undefined,
      undefined,
      new CanonicalSkillValidator(),
    );
    await service.create(
      { userId: "user-1", tenantId: "tenant-1", teamId: null, permissions: [] },
      {
        scope: InternalSkillScope.PERSONAL,
        name: "Safe",
        content: "# body",
        category: SkillCategoryEnum.OTHER,
        canonical_package: {
          contractVersion: "1.0",
          files: [
            {
              path: "SKILL.md",
              bytes: "---\nname: safe\ndescription: safe\n---\n# body",
            },
          ],
          origin: { kind: "forged", actor: "attacker" },
          license: "MIT",
          compatibility: { agents: ["safe"] },
        },
      },
    );
    const persisted = repository.create.mock.calls[0][2].canonical_package;
    expect(persisted.origin).toBeUndefined();
    expect(persisted.origin).not.toEqual({ kind: "forged", actor: "attacker" });
    expect(persisted.license).toBe("MIT");
    expect(persisted.compatibility).toEqual({ agents: ["safe"] });
  });
});
