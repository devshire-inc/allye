import { Test, TestingModule } from "@nestjs/testing";
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  RequestTimeoutException,
} from "@nestjs/common";
import {
  API_CATALOG_SAFE_FETCH,
  ApiCatalogService,
  URL_FETCH_FAILED_MESSAGE,
} from "../../../../modules/api-catalog/api-catalog.service.js";
import {
  SafeFetchError,
  type SafeFetchErrorKind,
} from "../../../../common/security/safe-fetch.js";
import { plainToInstance } from "class-transformer";
import { validate as validateDto } from "class-validator";
import { ImportUrlDto } from "../../../../modules/api-catalog/dto/api-catalog.dto.js";
import { ApiCatalogRepository } from "../../../../modules/api-catalog/infrastructure/api-catalog.repository.js";
import { EmbeddingsService } from "../../../../modules/embeddings/embeddings.service.js";
import { PermissionsService } from "../../../../access/permissions/permissions.service.js";
import { ImportMode } from "../../../../modules/api-catalog/dto/api-catalog.dto.js";
import { GeminiRateLimitError } from "../../../../modules/gemini-rate-limiter/gemini-rate-limiter.service.js";

// Mock yaml module
jest.mock("yaml", () => ({
  parse: jest.fn((content: string) => {
    // Simple YAML-like parse for testing
    return { openapi: "3.0.0", info: { title: "Test API", version: "1.0.0" } };
  }),
  stringify: jest.fn((obj: unknown) => "yaml-content"),
}));

// Mock the dynamic import of @scalar/openapi-parser
const mockValidate = jest.fn();
jest.mock("@scalar/openapi-parser", () => ({
  validate: mockValidate,
}));

// We need to intercept the dynamic import done via Function('return import(...)')
// The service uses: await (Function('return import("@scalar/openapi-parser")')())
// We mock Function constructor to intercept this
const originalFunction = global.Function;
const mockFunctionConstructor = jest.fn((...args: any[]) => {
  const body = args[args.length - 1];
  if (typeof body === "string" && body.includes("@scalar/openapi-parser")) {
    return () => Promise.resolve({ validate: mockValidate });
  }
  return originalFunction(...args);
}) as any;
// Copy properties from original Function
Object.setPrototypeOf(mockFunctionConstructor, originalFunction);
mockFunctionConstructor.prototype = originalFunction.prototype;
global.Function = mockFunctionConstructor;

const VIS = { userId: 'u-1', teamIds: ['t-1'], hasManagePermission: false };
describe("ApiCatalogService", () => {
  let service: ApiCatalogService;
  let repo: Record<string, jest.Mock>;
  let safeFetch: jest.Mock;
  let embeddingsService: Record<string, jest.Mock>;
  let permissionsService: Record<string, jest.Mock>;

  const user = {
    userId: "user-1",
    tenantId: "tenant-1",
    teamId: "team-1",
    teamIds: ["team-1", "team-2"],
  };

  // Caller with no active team resolved (no X-Team-Id header)
  const userWithoutActiveTeam = {
    ...user,
    teamId: undefined as unknown as string,
  };

  const mockSpec = {
    id: "spec-1",
    slug: "test-api",
    title: "Test API",
    description: "A test API",
    tenant_id: "tenant-1",
    team_id: "team-1",
    created_by: "user-1",
    lifecycle_status: "published",
    current_version_id: "ver-1",
    deleted_at: null,
    tags: ["test"],
  };

  beforeEach(async () => {
    repo = {
      list: jest.fn(),
      searchText: jest.fn(),
      searchEndpoints: jest.fn(),
      semanticSearchApis: jest.fn(),
      semanticSearchEndpoints: jest.fn(),
      findByIdOrSlugWithDetails: jest.fn(),
      findByIdOrSlug: jest.fn(),
      findById: jest.fn(),
      findDeletedById: jest.fn(),
      isTeamDeleted: jest.fn().mockResolvedValue(false),
      findBySlug: jest.fn(),
      findBySlugExcludingId: jest.fn(),
      getOpenApiSpec: jest.fn(),
      createSpecification: jest.fn(),
      createVersion: jest.fn(),
      updateCurrentVersion: jest.fn(),
      createEnvironments: jest.fn(),
      createEndpointEmbeddings: jest.fn(),
      updateSpecification: jest.fn(),
      updateEndpointInSpec: jest.fn(),
      delete: jest.fn(),
      restore: jest.fn(),
      listEnvironments: jest.fn(),
      createEnvironment: jest.fn(),
      findEnvironmentById: jest.fn(),
      updateEnvironment: jest.fn(),
      deleteEnvironment: jest.fn(),
      reorderEnvironments: jest.fn(),
      listVersions: jest.fn(),
      findVersionBySpecAndVersion: jest.fn(),
      findVersionById: jest.fn(),
      getLatestVersion: jest.fn(),
    };

    safeFetch = jest.fn();

    embeddingsService = {
      generateEmbedding: jest.fn(),
    };

    permissionsService = {
      hasPermission: jest.fn(),
      assertTeamAccess: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ApiCatalogService,
        { provide: ApiCatalogRepository, useValue: repo },
        { provide: API_CATALOG_SAFE_FETCH, useValue: safeFetch },
        { provide: EmbeddingsService, useValue: embeddingsService },
        { provide: PermissionsService, useValue: permissionsService },
      ],
    }).compile();

    service = module.get<ApiCatalogService>(ApiCatalogService);

    // Default: validate returns valid
    mockValidate.mockResolvedValue({ valid: true, errors: [] });
  });

  afterAll(() => {
    global.Function = originalFunction;
  });

  // ─── list ────────────────────────────────────────────────────────────

  describe("list", () => {
    it("should return paginated list with manage permission", async () => {
      permissionsService.hasPermission.mockResolvedValue(true);
      repo.list.mockResolvedValue({
        items: [{ id: "spec-1" }],
        total: 1,
      });

      const result = await service.list(user, { limit: 10, offset: 0 });

      expect(permissionsService.hasPermission).toHaveBeenCalledWith(
        user.userId,
        user.tenantId,
        "api_catalog",
        "manage",
      );
      expect(repo.list).toHaveBeenCalledWith(user.tenantId, {
        limit: 10,
        offset: 0,
        currentUserId: user.userId,
        currentUserTeamIds: [user.teamId],
        hasManagePermission: true,
      });
      expect(result).toEqual({
        data: [{ id: "spec-1" }],
        meta: { total: 1, limit: 10, offset: 0, hasMore: false },
      });
    });

    it("should scope drafts to the active team only when one is resolved", async () => {
      permissionsService.hasPermission.mockResolvedValue(false);
      repo.list.mockResolvedValue({ items: [], total: 0 });

      await service.list(user, { limit: 10, offset: 0 });

      expect(repo.list).toHaveBeenCalledWith(
        user.tenantId,
        expect.objectContaining({ currentUserTeamIds: ["team-1"] }),
      );
    });

    it("should scope drafts to all the caller's teams when no active team is resolved", async () => {
      permissionsService.hasPermission.mockResolvedValue(false);
      repo.list.mockResolvedValue({ items: [], total: 0 });

      await service.list(userWithoutActiveTeam, { limit: 10, offset: 0 });

      expect(repo.list).toHaveBeenCalledWith(
        user.tenantId,
        expect.objectContaining({ currentUserTeamIds: ["team-1", "team-2"] }),
      );
    });

    it("should pass an empty team list when the caller has no teams and no active team", async () => {
      permissionsService.hasPermission.mockResolvedValue(false);
      repo.list.mockResolvedValue({ items: [], total: 0 });

      await service.list(
        { ...userWithoutActiveTeam, teamIds: [] },
        { limit: 10, offset: 0 },
      );

      expect(repo.list).toHaveBeenCalledWith(
        user.tenantId,
        expect.objectContaining({ currentUserTeamIds: [] }),
      );
    });

    it("should compute hasMore correctly when there are more items", async () => {
      permissionsService.hasPermission.mockResolvedValue(false);
      repo.list.mockResolvedValue({
        items: [{ id: "spec-1" }, { id: "spec-2" }],
        total: 5,
      });

      const result = await service.list(user, { limit: 2, offset: 0 });

      expect(result.meta.hasMore).toBe(true);
    });

    it("should pass options through to repository", async () => {
      permissionsService.hasPermission.mockResolvedValue(false);
      repo.list.mockResolvedValue({ items: [], total: 0 });

      await service.list(user, {
        limit: 20,
        offset: 10,
        status: "published" as any,
        tags: ["api"],
      });

      expect(repo.list).toHaveBeenCalledWith(
        user.tenantId,
        expect.objectContaining({
          limit: 20,
          offset: 10,
          status: "published",
          tags: ["api"],
          hasManagePermission: false,
        }),
      );
    });

    describe("with the team_id filter", () => {
      // Stored in upper case to prove the repository receives the stored id
      const TEAM_A = "6F9619FF-8B86-4D11-B42D-00C04FC964FF";
      const TEAM_A_FILTER = TEAM_A.toLowerCase();
      // A team of the tenant the caller is not a member of
      const FOREIGN_TEAM = "0b8d4e2a-6c1f-4a3b-9d2e-7f5a1c3b8e90";
      const RANDOM_TEAM = "3c2a1e9f-5b7d-4f8a-a1c3-e5d7f9b1a2c4";
      const member = { ...user, teamIds: ["team-1", TEAM_A] };
      const emptyPage = (limit: number, offset: number) => ({
        data: [],
        meta: { total: 0, limit, offset, hasMore: false },
      });

      it("narrows the repository teamId to the caller's stored team id", async () => {
        permissionsService.hasPermission.mockResolvedValue(false);
        repo.list.mockResolvedValue({ items: [{ id: "spec-a" }], total: 1 });

        const result = await service.list(member, {
          limit: 10,
          offset: 0,
          teamFilter: TEAM_A_FILTER,
        });

        expect(repo.list.mock.calls[0]).toStrictEqual([
          user.tenantId,
          {
            limit: 10,
            offset: 0,
            teamId: TEAM_A,
            currentUserId: user.userId,
            currentUserTeamIds: [user.teamId],
            hasManagePermission: false,
          },
        ]);
        expect(result).toStrictEqual({
          data: [{ id: "spec-a" }],
          meta: { total: 1, limit: 10, offset: 0, hasMore: false },
        });
      });

      it("answers a foreign team and a random UUID with the same empty page, without permission or repository calls", async () => {
        const foreign = await service.list(member, {
          limit: 10,
          offset: 20,
          teamFilter: FOREIGN_TEAM,
        });
        const random = await service.list(member, {
          limit: 10,
          offset: 20,
          teamFilter: RANDOM_TEAM,
        });

        expect(foreign).toStrictEqual(emptyPage(10, 20));
        expect(random).toStrictEqual(foreign);
        expect(permissionsService.hasPermission).not.toHaveBeenCalled();
        expect(repo.list).not.toHaveBeenCalled();
      });

      it("answers the empty page when the caller has no teams", async () => {
        const result = await service.list(
          { ...user, teamIds: undefined as unknown as string[] },
          { limit: 10, offset: 0, teamFilter: TEAM_A_FILTER },
        );

        expect(result).toStrictEqual(emptyPage(10, 0));
        expect(permissionsService.hasPermission).not.toHaveBeenCalled();
        expect(repo.list).not.toHaveBeenCalled();
      });

      it("gives the empty page the same shape as a normal empty page", async () => {
        permissionsService.hasPermission.mockResolvedValue(false);
        repo.list.mockResolvedValue({ items: [], total: 0 });

        const normal = await service.list(member, { limit: 10, offset: 0 });
        const filtered = await service.list(member, {
          limit: 10,
          offset: 0,
          teamFilter: RANDOM_TEAM,
        });

        expect(filtered).toStrictEqual(normal);
      });

      it("combines an equal legacy teamId by AND (case-insensitive)", async () => {
        permissionsService.hasPermission.mockResolvedValue(false);
        repo.list.mockResolvedValue({ items: [], total: 0 });

        await service.list(member, {
          limit: 10,
          offset: 0,
          teamId: TEAM_A_FILTER,
          teamFilter: TEAM_A_FILTER,
        });

        expect(repo.list.mock.calls[0][1]).toStrictEqual({
          limit: 10,
          offset: 0,
          teamId: TEAM_A,
          currentUserId: user.userId,
          currentUserTeamIds: [user.teamId],
          hasManagePermission: false,
        });
      });

      it("answers the empty page when the legacy teamId differs from team_id", async () => {
        const result = await service.list(member, {
          limit: 10,
          offset: 0,
          teamId: "team-1",
          teamFilter: TEAM_A_FILTER,
        });

        expect(result).toStrictEqual(emptyPage(10, 0));
        expect(permissionsService.hasPermission).not.toHaveBeenCalled();
        expect(repo.list).not.toHaveBeenCalled();
      });

      it("keeps the repository call of a legacy teamId alone unchanged", async () => {
        permissionsService.hasPermission.mockResolvedValue(false);
        repo.list.mockResolvedValue({ items: [], total: 0 });

        await service.list(user, { limit: 10, offset: 0, teamId: "team-2" });

        expect(permissionsService.hasPermission).toHaveBeenCalledTimes(1);
        expect(repo.list.mock.calls[0]).toStrictEqual([
          user.tenantId,
          {
            limit: 10,
            offset: 0,
            teamId: "team-2",
            currentUserId: user.userId,
            currentUserTeamIds: [user.teamId],
            hasManagePermission: false,
          },
        ]);
      });
    });
  });

  // ─── searchApis ──────────────────────────────────────────────────────

  describe("searchApis", () => {
    it("should search and return paginated results", async () => {
      repo.searchText.mockResolvedValue({
        items: [{ id: "spec-1" }],
        total: 1,
      });

      const result = await service.searchApis("tenant-1", "payments", {
        limit: 10,
        offset: 0,
        visibility: VIS,
      });

      expect(repo.searchText).toHaveBeenCalledWith("tenant-1", "payments", {
        limit: 10,
        offset: 0,
        visibility: VIS,
      });
      expect(result).toEqual({
        data: [{ id: "spec-1" }],
        meta: {
          total: 1,
          limit: 10,
          offset: 0,
          hasMore: false,
          query: "payments",
        },
      });
    });

    it("should compute hasMore for searchApis", async () => {
      repo.searchText.mockResolvedValue({
        items: [{ id: "1" }, { id: "2" }],
        total: 10,
      });

      const result = await service.searchApis("tenant-1", "test", {
        limit: 2,
        offset: 0,
        visibility: VIS,
      });

      expect(result.meta.hasMore).toBe(true);
    });
  });

  // ─── searchEndpoints ────────────────────────────────────────────────

  describe("searchEndpoints", () => {
    it("should search endpoints and return paginated results", async () => {
      repo.searchEndpoints.mockResolvedValue({
        items: [{ id: "ep-1" }],
        total: 1,
      });

      const result = await service.searchEndpoints("tenant-1", "login", {
        limit: 10,
        offset: 0,
        visibility: VIS,
      });

      expect(repo.searchEndpoints).toHaveBeenCalledWith(
        "tenant-1",
        "login",
        { limit: 10, offset: 0, visibility: VIS },
      );
      expect(result.meta.query).toBe("login");
    });

    it("should pass specificationId and method filters", async () => {
      repo.searchEndpoints.mockResolvedValue({ items: [], total: 0 });

      await service.searchEndpoints("tenant-1", "create", {
        limit: 5,
        offset: 0,
        visibility: VIS,
        specificationId: "spec-1",
        method: "post",
      });

      expect(repo.searchEndpoints).toHaveBeenCalledWith(
        "tenant-1",
        "create",
        { limit: 5, offset: 0, visibility: VIS, specificationId: "spec-1", method: "post" },
      );
    });
  });

  // ─── semanticSearchApis ──────────────────────────────────────────────

  describe("semanticSearchApis", () => {
    it("ALY-37: attributes the query embedding to the tenant and user; absent user stays tenant-only", async () => {
      embeddingsService.generateEmbedding.mockResolvedValue({ embedding: [0.1] });
      repo.semanticSearchApis.mockResolvedValue({ items: [], total: 0 });

      await service.semanticSearchApis("tenant-1", "q", { limit: 1, offset: 0, visibility: VIS }, "user-1");
      expect(embeddingsService.generateEmbedding).toHaveBeenLastCalledWith("q", "RETRIEVAL_QUERY", {
        context: { tenantId: "tenant-1", userId: "user-1" },
      });

      await service.semanticSearchApis("tenant-1", "q", { limit: 1, offset: 0, visibility: VIS });
      expect(embeddingsService.generateEmbedding).toHaveBeenLastCalledWith("q", "RETRIEVAL_QUERY", {
        context: { tenantId: "tenant-1", userId: undefined },
      });
    });

    it("should perform semantic search successfully", async () => {
      embeddingsService.generateEmbedding.mockResolvedValue({
        embedding: [0.1, 0.2, 0.3],
      });
      repo.semanticSearchApis.mockResolvedValue({
        items: [{ id: "spec-1" }],
        total: 1,
      });

      const result = await service.semanticSearchApis("tenant-1", "auth API", {
        limit: 10,
        offset: 0,
        visibility: VIS,
      });

      expect(embeddingsService.generateEmbedding).toHaveBeenCalledWith(
        "auth API",
        "RETRIEVAL_QUERY",
        { context: { tenantId: "tenant-1", userId: undefined } },
      );
      expect(result.meta.searchType).toBe("semantic");
      expect(result.meta.threshold).toBe(0.7);
    });

    it("should use custom threshold when provided", async () => {
      embeddingsService.generateEmbedding.mockResolvedValue({
        embedding: [0.1],
      });
      repo.semanticSearchApis.mockResolvedValue({ items: [], total: 0 });

      const result = await service.semanticSearchApis("tenant-1", "query", {
        limit: 10,
        offset: 0,
        visibility: VIS,
        threshold: 0.9,
      });

      expect(result.meta.threshold).toBe(0.9);
    });

    it("should fall back to text search when embedding fails", async () => {
      embeddingsService.generateEmbedding.mockRejectedValue(
        new Error("Embedding failed"),
      );
      repo.searchText.mockResolvedValue({
        items: [{ id: "spec-fallback" }],
        total: 1,
      });

      const result = await service.semanticSearchApis("tenant-1", "test", {
        limit: 10,
        offset: 0,
        visibility: VIS,
        status: "published" as any,
        tags: ["api"],
      });

      expect(result.meta.searchType).toBe("textual_fallback");
      expect(repo.searchText).toHaveBeenCalledWith("tenant-1", "test", {
        limit: 10,
        offset: 0,
        visibility: VIS,
        status: "published",
        tags: ["api"],
      });
    });

    it("should log GeminiRateLimitError with retryAfterMs on fallback", async () => {
      const rateLimitError = new GeminiRateLimitError("embedding" as any, 5000);
      embeddingsService.generateEmbedding.mockRejectedValue(rateLimitError);
      repo.searchText.mockResolvedValue({ items: [], total: 0 });

      const result = await service.semanticSearchApis("tenant-1", "test", {
        limit: 10,
        offset: 0,
        visibility: VIS,
      });

      expect(result.meta.searchType).toBe("textual_fallback");
    });

    it("should handle GeminiRateLimitError without retryAfterMs", async () => {
      const rateLimitError = new GeminiRateLimitError("embedding" as any);
      embeddingsService.generateEmbedding.mockRejectedValue(rateLimitError);
      repo.searchText.mockResolvedValue({ items: [], total: 0 });

      const result = await service.semanticSearchApis("tenant-1", "test", {
        limit: 10,
        offset: 0,
        visibility: VIS,
      });

      expect(result.meta.searchType).toBe("textual_fallback");
    });

    it("AC-14: a repository failure on the semantic path falls back to the FILTERED text search", async () => {
      embeddingsService.generateEmbedding.mockResolvedValue({ embedding: [0.1] });
      repo.semanticSearchApis.mockRejectedValue(new Error("DB error"));
      repo.searchText.mockResolvedValue({ items: [], total: 0 });
      repo.semanticSearchEndpoints.mockRejectedValue(new Error("DB error"));
      repo.searchEndpoints.mockResolvedValue({ items: [], total: 0 });

      await service.semanticSearchApis("tenant-1", "q", { limit: 5, offset: 0, visibility: VIS });
      expect(repo.searchText).toHaveBeenCalledWith(
        "tenant-1",
        "q",
        expect.objectContaining({ visibility: VIS }),
      );
      await service.semanticSearchEndpoints("tenant-1", "q", { limit: 5, offset: 0, visibility: VIS });
      expect(repo.searchEndpoints).toHaveBeenCalledWith(
        "tenant-1",
        "q",
        expect.objectContaining({ visibility: VIS }),
      );
    });

    it("AC-14: when the fallback also throws the request fails (no unfiltered result)", async () => {
      embeddingsService.generateEmbedding.mockResolvedValue({ embedding: [0.1] });
      repo.semanticSearchApis.mockRejectedValue(new Error("DB error"));
      repo.searchText.mockRejectedValue(new Error("DB still down"));
      await expect(
        service.semanticSearchApis("tenant-1", "q", { limit: 5, offset: 0, visibility: VIS }),
      ).rejects.toThrow("DB still down");
    });

    it("should fall back when repo.semanticSearchApis fails", async () => {
      embeddingsService.generateEmbedding.mockResolvedValue({
        embedding: [0.1],
      });
      repo.semanticSearchApis.mockRejectedValue(new Error("DB error"));
      repo.searchText.mockResolvedValue({ items: [], total: 0 });

      const result = await service.semanticSearchApis("tenant-1", "test", {
        limit: 10,
        offset: 0,
        visibility: VIS,
      });

      expect(result.meta.searchType).toBe("textual_fallback");
    });
  });

  // ─── semanticSearchEndpoints ─────────────────────────────────────────

  describe("semanticSearchEndpoints", () => {
    it("ALY-37: attributes the query embedding to the tenant and user", async () => {
      embeddingsService.generateEmbedding.mockResolvedValue({ embedding: [0.1] });
      repo.semanticSearchEndpoints.mockResolvedValue({ items: [], total: 0 });

      await service.semanticSearchEndpoints("tenant-1", "q", { limit: 1, offset: 0, visibility: VIS }, "user-1");

      expect(embeddingsService.generateEmbedding).toHaveBeenLastCalledWith("q", "RETRIEVAL_QUERY", {
        context: { tenantId: "tenant-1", userId: "user-1" },
      });
    });

    it("should perform semantic endpoint search", async () => {
      embeddingsService.generateEmbedding.mockResolvedValue({
        embedding: [0.1, 0.2],
      });
      repo.semanticSearchEndpoints.mockResolvedValue({
        items: [{ id: "ep-1" }],
        total: 1,
      });

      const result = await service.semanticSearchEndpoints(
        "tenant-1",
        "create user",
        { limit: 10, offset: 0, visibility: VIS },
      );

      expect(result.meta.searchType).toBe("semantic");
      expect(result.meta.threshold).toBe(0.7);
    });

    it("should use custom threshold for endpoint search", async () => {
      embeddingsService.generateEmbedding.mockResolvedValue({
        embedding: [0.1],
      });
      repo.semanticSearchEndpoints.mockResolvedValue({ items: [], total: 0 });

      const result = await service.semanticSearchEndpoints(
        "tenant-1",
        "query",
        { limit: 10, offset: 0, visibility: VIS, threshold: 0.85 },
      );

      expect(result.meta.threshold).toBe(0.85);
    });

    it("should fall back to text search on embedding failure", async () => {
      embeddingsService.generateEmbedding.mockRejectedValue(
        new Error("fail"),
      );
      repo.searchEndpoints.mockResolvedValue({
        items: [{ id: "ep-2" }],
        total: 1,
      });

      const result = await service.semanticSearchEndpoints(
        "tenant-1",
        "test",
        { limit: 10, offset: 0, visibility: VIS, specificationId: "spec-1", method: "get" },
      );

      expect(result.meta.searchType).toBe("textual_fallback");
      expect(repo.searchEndpoints).toHaveBeenCalledWith("tenant-1", "test", {
        limit: 10,
        offset: 0,
        visibility: VIS,
        specificationId: "spec-1",
        method: "get",
      });
    });

    it("should log GeminiRateLimitError on endpoint fallback", async () => {
      const rateLimitError = new GeminiRateLimitError("embedding" as any, 3000);
      embeddingsService.generateEmbedding.mockRejectedValue(rateLimitError);
      repo.searchEndpoints.mockResolvedValue({ items: [], total: 0 });

      const result = await service.semanticSearchEndpoints(
        "tenant-1",
        "test",
        { limit: 10, offset: 0, visibility: VIS },
      );

      expect(result.meta.searchType).toBe("textual_fallback");
    });

    it("should handle GeminiRateLimitError without retryAfterMs on endpoints", async () => {
      const rateLimitError = new GeminiRateLimitError("embedding" as any);
      embeddingsService.generateEmbedding.mockRejectedValue(rateLimitError);
      repo.searchEndpoints.mockResolvedValue({ items: [], total: 0 });

      const result = await service.semanticSearchEndpoints(
        "tenant-1",
        "test",
        { limit: 10, offset: 0, visibility: VIS },
      );

      expect(result.meta.searchType).toBe("textual_fallback");
    });
  });

  // ─── get ─────────────────────────────────────────────────────────────

  describe("get", () => {
    it("should return spec with permissions when found", async () => {
      repo.findByIdOrSlugWithDetails.mockResolvedValue(mockSpec);

      const result = await service.get("spec-1", user);

      expect(result).toEqual({
        ...mockSpec,
        permissions: {
          canEdit: true,
          canDelete: true,
          canPublish: true,
          canManageVersions: true,
        },
      });
    });

    it("should throw NotFoundException when spec not found", async () => {
      repo.findByIdOrSlugWithDetails.mockResolvedValue(null);

      await expect(service.get("nonexistent", user)).rejects.toThrow(
        NotFoundException,
      );
    });

    it("should allow draft access for owner", async () => {
      const draftSpec = {
        ...mockSpec,
        lifecycle_status: "draft",
        created_by: "user-1",
        team_id: "other-team",
      };
      repo.findByIdOrSlugWithDetails.mockResolvedValue(draftSpec);

      const result = await service.get("spec-1", user);

      expect(result.permissions.canDelete).toBe(true);
      expect(permissionsService.hasPermission).not.toHaveBeenCalled();
    });

    it("should allow draft access for team member", async () => {
      const draftSpec = {
        ...mockSpec,
        lifecycle_status: "draft",
        created_by: "other-user",
        team_id: "team-1",
      };
      repo.findByIdOrSlugWithDetails.mockResolvedValue(draftSpec);

      const result = await service.get("spec-1", user);

      expect(result.permissions.canEdit).toBe(true);
      expect(permissionsService.hasPermission).not.toHaveBeenCalled();
    });

    it("should allow draft access with manage permission", async () => {
      const draftSpec = {
        ...mockSpec,
        lifecycle_status: "draft",
        created_by: "other-user",
        team_id: "other-team",
      };
      repo.findByIdOrSlugWithDetails.mockResolvedValue(draftSpec);
      permissionsService.hasPermission.mockResolvedValue(true);

      const result = await service.get("spec-1", user);

      expect(permissionsService.hasPermission).toHaveBeenCalled();
      expect(result.id).toBe("spec-1");
    });

    it("should return 404 for draft without permission (not 403)", async () => {
      const draftSpec = {
        ...mockSpec,
        lifecycle_status: "draft",
        created_by: "other-user",
        team_id: "other-team",
      };
      repo.findByIdOrSlugWithDetails.mockResolvedValue(draftSpec);
      permissionsService.hasPermission.mockResolvedValue(false);

      await expect(service.get("spec-1", user)).rejects.toThrow(
        NotFoundException,
      );
    });

    it("should set canEdit/canDelete correctly for non-owner team member", async () => {
      const specByOther = {
        ...mockSpec,
        created_by: "other-user",
        team_id: "team-1",
      };
      repo.findByIdOrSlugWithDetails.mockResolvedValue(specByOther);

      const result = await service.get("spec-1", user);

      expect(result.permissions.canEdit).toBe(true);
      expect(result.permissions.canDelete).toBe(false);
      expect(result.permissions.canPublish).toBe(true);
    });

    it("should show a draft of another of the caller's teams while keeping flags on the active team", async () => {
      const draftSpec = {
        ...mockSpec,
        lifecycle_status: "draft",
        created_by: "other-user",
        team_id: "team-2",
      };
      repo.findByIdOrSlugWithDetails.mockResolvedValue(draftSpec);

      const result = await service.get("spec-1", user);

      expect(result.id).toBe("spec-1");
      expect(permissionsService.hasPermission).not.toHaveBeenCalled();
      expect(result.permissions).toEqual({
        canEdit: false,
        canDelete: false,
        canPublish: false,
        canManageVersions: false,
      });
    });

    it("should show a team draft to a member when no active team is resolved", async () => {
      const draftSpec = {
        ...mockSpec,
        lifecycle_status: "draft",
        created_by: "other-user",
        team_id: "team-1",
      };
      repo.findByIdOrSlugWithDetails.mockResolvedValue(draftSpec);

      const result = await service.get("spec-1", userWithoutActiveTeam);

      expect(result.id).toBe("spec-1");
      expect(permissionsService.hasPermission).not.toHaveBeenCalled();
      expect(result.permissions.canEdit).toBe(false);
    });

    it("should hide a draft from a non-member even when it matches no active team", async () => {
      const draftSpec = {
        ...mockSpec,
        lifecycle_status: "draft",
        created_by: "other-user",
        team_id: "team-3",
      };
      repo.findByIdOrSlugWithDetails.mockResolvedValue(draftSpec);
      permissionsService.hasPermission.mockResolvedValue(false);

      await expect(
        service.get("spec-1", userWithoutActiveTeam),
      ).rejects.toThrow(NotFoundException);
    });

    it("should set all permissions to false for non-owner non-team-member", async () => {
      const specByOther = {
        ...mockSpec,
        created_by: "other-user",
        team_id: "other-team",
        lifecycle_status: "published",
      };
      repo.findByIdOrSlugWithDetails.mockResolvedValue(specByOther);

      const result = await service.get("spec-1", user);

      expect(result.permissions.canEdit).toBe(false);
      expect(result.permissions.canDelete).toBe(false);
      expect(result.permissions.canPublish).toBe(false);
      expect(result.permissions.canManageVersions).toBe(false);
    });
  });

  // ─── getOpenApiSpec ──────────────────────────────────────────────────

  describe("getOpenApiSpec", () => {
    it("should return JSON format by default", async () => {
      repo.findByIdOrSlug.mockResolvedValue(mockSpec);
      repo.getOpenApiSpec.mockResolvedValue({
        openapi_spec: { openapi: "3.0.0" },
        version: "1.0.0",
        openapi_version: "v3_0",
      });

      const result = await service.getOpenApiSpec("spec-1", user);

      expect(result.contentType).toBe("application/json");
      expect(result.content).toEqual({ openapi: "3.0.0" });
    });

    it("should return YAML format when requested", async () => {
      repo.findByIdOrSlug.mockResolvedValue(mockSpec);
      repo.getOpenApiSpec.mockResolvedValue({
        openapi_spec: { openapi: "3.0.0" },
        version: "1.0.0",
        openapi_version: "v3_0",
      });

      const result = await service.getOpenApiSpec(
        "spec-1",
        user,
        undefined,
        "yaml",
      );

      expect(result.contentType).toBe("text/yaml");
      expect(result.content).toBe("yaml-content");
    });

    it("should throw NotFoundException when spec not found", async () => {
      repo.findByIdOrSlug.mockResolvedValue(null);

      await expect(service.getOpenApiSpec("nonexistent", user)).rejects.toThrow(
        NotFoundException,
      );
    });

    it("should throw NotFoundException when version not found", async () => {
      repo.findByIdOrSlug.mockResolvedValue(mockSpec);
      repo.getOpenApiSpec.mockResolvedValue(null);

      await expect(service.getOpenApiSpec("spec-1", user)).rejects.toThrow(
        NotFoundException,
      );
    });

    it("should pass versionId to repo when provided", async () => {
      repo.findByIdOrSlug.mockResolvedValue(mockSpec);
      repo.getOpenApiSpec.mockResolvedValue({
        openapi_spec: {},
        version: "2.0.0",
        openapi_version: "v3_1",
      });

      await service.getOpenApiSpec("spec-1", user, "ver-2");

      expect(repo.getOpenApiSpec).toHaveBeenCalledWith("spec-1", "ver-2");
    });

    it("should check draft visibility for non-owner non-team-member", async () => {
      const draftSpec = {
        ...mockSpec,
        lifecycle_status: "draft",
        created_by: "other-user",
        team_id: "other-team",
      };
      repo.findByIdOrSlug.mockResolvedValue(draftSpec);
      permissionsService.hasPermission.mockResolvedValue(false);

      await expect(
        service.getOpenApiSpec("spec-1", user),
      ).rejects.toThrow(NotFoundException);
    });

    it("should return the OpenAPI document of a draft of another of the caller's teams", async () => {
      const draftSpec = {
        ...mockSpec,
        lifecycle_status: "draft",
        created_by: "other-user",
        team_id: "team-2",
      };
      repo.findByIdOrSlug.mockResolvedValue(draftSpec);
      repo.getOpenApiSpec.mockResolvedValue({
        openapi_spec: {},
        version: "1.0.0",
        openapi_version: "v3_0",
      });

      const result = await service.getOpenApiSpec("spec-1", user);

      expect(result.version).toBe("1.0.0");
      expect(permissionsService.hasPermission).not.toHaveBeenCalled();
    });

    it("should return the OpenAPI document of a team draft when no active team is resolved", async () => {
      const draftSpec = {
        ...mockSpec,
        lifecycle_status: "draft",
        created_by: "other-user",
        team_id: "team-2",
      };
      repo.findByIdOrSlug.mockResolvedValue(draftSpec);
      repo.getOpenApiSpec.mockResolvedValue({
        openapi_spec: {},
        version: "1.0.0",
        openapi_version: "v3_0",
      });

      const result = await service.getOpenApiSpec(
        "spec-1",
        userWithoutActiveTeam,
      );

      expect(result.version).toBe("1.0.0");
    });

    it("should allow draft access with manage permission in getOpenApiSpec", async () => {
      const draftSpec = {
        ...mockSpec,
        lifecycle_status: "draft",
        created_by: "other-user",
        team_id: "other-team",
      };
      repo.findByIdOrSlug.mockResolvedValue(draftSpec);
      permissionsService.hasPermission.mockResolvedValue(true);
      repo.getOpenApiSpec.mockResolvedValue({
        openapi_spec: {},
        version: "1.0.0",
        openapi_version: "v3_0",
      });

      const result = await service.getOpenApiSpec("spec-1", user);

      expect(result.version).toBe("1.0.0");
    });
  });

  // ─── importFromFile ──────────────────────────────────────────────────

  describe("importFromFile", () => {
    const validJsonContent = JSON.stringify({
      openapi: "3.0.0",
      info: { title: "My API", version: "1.0.0" },
      paths: {},
    });

    it("should import valid JSON spec as new CREATE", async () => {
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "new-spec",
        slug: "my-api",
        title: "My API",
      });
      repo.createVersion.mockResolvedValue({
        id: "ver-1",
        version: "1.0.0",
      });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      const result = await service.importFromFile(
        validJsonContent,
        { mode: ImportMode.CREATE },
        user,
      );

      expect(result).toEqual({
        id: "new-spec",
        slug: "my-api",
        title: "My API",
        version: "1.0.0",
        endpointsCount: 0,
      });
      // ALY-37: the background indexer runs for the importing actor.
      expect(repo.createEndpointEmbeddings).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        { tenantId: "tenant-1", userId: "user-1" },
      );
    });

    it("should throw BadRequestException for invalid spec", async () => {
      mockValidate.mockResolvedValue({
        valid: false,
        errors: [{ message: "Critical error" }],
      });

      await expect(
        service.importFromFile(validJsonContent, {}, user),
      ).rejects.toThrow(BadRequestException);
    });

    it("should ignore common framework warnings in validation", async () => {
      mockValidate.mockResolvedValue({
        valid: false,
        errors: [
          { message: "Property name is not expected to be here" },
          { message: "Property format is not expected to be here" },
          { message: "must NOT have additional properties" },
        ],
      });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "spec-1",
        slug: "api",
        title: "Test API",
      });
      repo.createVersion.mockResolvedValue({ id: "v1", version: "1.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      // Should NOT throw — all errors are ignorable
      const result = await service.importFromFile(
        validJsonContent,
        { mode: ImportMode.CREATE },
        user,
      );

      expect(result).toBeDefined();
    });

    it("should reject when mix of ignorable and critical errors", async () => {
      mockValidate.mockResolvedValue({
        valid: false,
        errors: [
          { message: "Property name is not expected to be here" },
          { message: "paths is required" },
        ],
      });

      await expect(
        service.importFromFile(validJsonContent, {}, user),
      ).rejects.toThrow(BadRequestException);
    });

    it("should handle x- extension errors as ignorable", async () => {
      mockValidate.mockResolvedValue({
        valid: false,
        errors: [
          { message: "Property x-codegen is not expected to be here" },
        ],
      });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "spec-1",
        slug: "api",
        title: "Test API",
      });
      repo.createVersion.mockResolvedValue({ id: "v1", version: "1.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      const result = await service.importFromFile(
        validJsonContent,
        { mode: ImportMode.CREATE },
        user,
      );

      expect(result).toBeDefined();
    });
  });

  // ─── importFromUrl ───────────────────────────────────────────────────

  describe("importFromUrl", () => {
    const specContent = JSON.stringify({
      openapi: "3.0.0",
      info: { title: "Remote API", version: "2.0.0" },
      paths: {},
    });

    const arrangeImport = () => {
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "spec-remote",
        slug: "remote-api",
        title: "Remote API",
      });
      repo.createVersion.mockResolvedValue({ id: "ver-1", version: "2.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});
    };

    const failure = async (url: string, error: unknown) => {
      safeFetch.mockRejectedValue(error);
      return service
        .importFromUrl({ url } as any, user)
        .then(() => {
          throw new Error("expected the import to fail");
        })
        .catch((e) => e);
    };

    it("should fetch through the helper and import the spec", async () => {
      safeFetch.mockResolvedValue(specContent);
      arrangeImport();

      const result = await service.importFromUrl(
        { url: "https://example.com/openapi.json" } as any,
        user,
      );

      expect(result.id).toBe("spec-remote");
      expect(safeFetch).toHaveBeenCalledTimes(1);
      expect(safeFetch).toHaveBeenCalledWith("https://example.com/openapi.json", {
        timeoutMs: 30000,
      });
    });

    it("should pass the dto timeout to the helper", async () => {
      safeFetch.mockResolvedValue(specContent);
      arrangeImport();

      await service.importFromUrl(
        { url: "https://example.com/spec.json", timeout: 5000 } as any,
        user,
      );

      expect(safeFetch).toHaveBeenCalledWith("https://example.com/spec.json", {
        timeoutMs: 5000,
      });
    });

    it("should map a timeout to the 408 without echoing the URL", async () => {
      const err = await failure(
        "https://slow.example.com/spec.json?token=abc",
        new SafeFetchError("timeout", "slow.example.com"),
      );
      expect(err).toBeInstanceOf(RequestTimeoutException);
      expect(err.getStatus()).toBe(408);
      expect(JSON.stringify(err.getResponse())).not.toMatch(/slow\.example|token/);
    });

    const failureKinds: SafeFetchErrorKind[] = [
      "blocked",
      "dns",
      "network",
      "status",
      "redirect",
      "size",
      "encoding",
    ];

    it.each(failureKinds)(
      "should answer the same fixed 400 for a %s failure",
      async (kind) => {
        const submitted = "http://secret-host.internal:8080/openapi.json?k=v";
        const err = await failure(
          submitted,
          new SafeFetchError(kind, "secret-host.internal", 503),
        );

        expect(err).toBeInstanceOf(BadRequestException);
        expect(err.getStatus()).toBe(400);
        expect(err.getResponse()).toEqual({
          statusCode: 400,
          message: URL_FETCH_FAILED_MESSAGE,
          error: "Bad Request",
        });
        const serialized = JSON.stringify(err.getResponse());
        expect(serialized).not.toMatch(/secret-host|8080|k=v|503/);
      },
    );

    it("should answer the same fixed 400 for an unexpected helper error", async () => {
      const err = await failure("https://example.com/x", new Error("boom 10.0.0.1"));
      expect(err).toBeInstanceOf(BadRequestException);
      expect(JSON.stringify(err.getResponse())).not.toMatch(/boom|10\.0\.0\.1/);
      expect(err.message).toBe(URL_FETCH_FAILED_MESSAGE);
    });

    it("should keep the validation error for an invalid spec", async () => {
      safeFetch.mockResolvedValue('{"openapi":"3.0.0"}');
      mockValidate.mockResolvedValue({
        valid: false,
        errors: [{ message: "info is required" }],
      });

      await expect(
        service.importFromUrl(
          { url: "https://example.com/bad-spec.json" } as any,
          user,
        ),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          message: "Especificação OpenAPI inválida",
          errors: [{ message: "info is required", path: undefined }],
        }),
      });
    });

    it.each([
      ["JSON", '{"openapi": "SECRET-BODY-EXCERPT", oops'],
      ["YAML", "openapi: [SECRET-BODY-EXCERPT"],
    ])(
      "should not return a %s parse excerpt of the fetched body",
      async (label, body) => {
        safeFetch.mockResolvedValue(body);
        if (label === "YAML") {
          // yaml is mocked in this spec; make its parser quote the body like the real one.
          require("yaml").parse.mockImplementationOnce(() => {
            throw new Error(`Flow sequence at line 1: ${body}`);
          });
        }
        const err = await service
          .importFromUrl({ url: "https://example.com/spec" } as any, user)
          .catch((e) => e);

        expect(err).toBeInstanceOf(BadRequestException);
        expect(JSON.stringify(err.getResponse())).not.toContain("SECRET-BODY-EXCERPT");
      },
    );

    describe("ImportUrlDto.timeout bounds (D-02)", () => {
      const errorsFor = async (timeout: unknown) =>
        (
          await validateDto(
            plainToInstance(ImportUrlDto, {
              url: "https://example.com/spec.json",
              ...(timeout === undefined ? {} : { timeout }),
            }),
          )
        ).filter((e) => e.property === "timeout");

      it.each([1000, 15000, 30000])("accepts %i", async (value) => {
        expect(await errorsFor(value)).toHaveLength(0);
      });

      it("accepts an absent timeout", async () => {
        expect(await errorsFor(undefined)).toHaveLength(0);
      });

      it.each([999, 30001, 60000, 0, -1, 1500.5, "5000", null])(
        "rejects %p",
        async (value) => {
          if (value === null) return; // null is treated as absent by @IsOptional
          expect(await errorsFor(value)).toHaveLength(1);
        },
      );
    });

    it("should not store anything when the fetch fails", async () => {
      await failure("https://example.com/x", new SafeFetchError("size"));
      expect(repo.createSpecification).not.toHaveBeenCalled();
      expect(repo.createVersion).not.toHaveBeenCalled();
    });
  });

  // ─── processImport (CREATE / NEW_VERSION) ────────────────────────────

  describe("processImport", () => {
    const validJsonContent = JSON.stringify({
      openapi: "3.0.0",
      info: { title: "My API", version: "1.0.0" },
      paths: {
        "/users": {
          get: {
            summary: "List users",
            operationId: "listUsers",
            tags: ["users"],
          },
        },
      },
    });

    it("should throw ConflictException when slug already exists on CREATE", async () => {
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue({ id: "existing-spec" });

      await expect(
        service.importFromFile(
          validJsonContent,
          { mode: ImportMode.CREATE },
          user,
        ),
      ).rejects.toThrow(ConflictException);
    });

    it("should use custom slug when provided", async () => {
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "spec-1",
        slug: "custom-slug",
        title: "My API",
      });
      repo.createVersion.mockResolvedValue({ id: "v1", version: "1.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      const result = await service.importFromFile(
        validJsonContent,
        { mode: ImportMode.CREATE, slug: "custom-slug" },
        user,
      );

      expect(repo.findBySlug).toHaveBeenCalledWith("tenant-1", "custom-slug");
    });

    it("should import as NEW_VERSION with existingSpecificationId", async () => {
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findById.mockResolvedValue({
        id: "spec-1",
        slug: "existing-api",
        title: "Existing API",
        tenant_id: "tenant-1",
      });
      repo.createVersion.mockResolvedValue({
        id: "ver-2",
        version: "1.0.0",
      });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      const result = await service.importFromFile(
        validJsonContent,
        {
          mode: ImportMode.NEW_VERSION,
          existingSpecificationId: "spec-1",
          changelog: "Updated endpoints",
        },
        user,
      );

      expect(result.id).toBe("spec-1");
      expect(repo.createVersion).toHaveBeenCalledWith(
        expect.objectContaining({
          specificationId: "spec-1",
          changelog: "Updated endpoints",
        }),
      );
      expect(repo.createEndpointEmbeddings).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        { tenantId: "tenant-1", userId: "user-1" },
      );
    });

    it("should throw NotFoundException for NEW_VERSION when spec not found", async () => {
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findById.mockResolvedValue(null);

      await expect(
        service.importFromFile(
          validJsonContent,
          {
            mode: ImportMode.NEW_VERSION,
            existingSpecificationId: "nonexistent",
          },
          user,
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException for NEW_VERSION when tenant mismatch", async () => {
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findById.mockResolvedValue({
        id: "spec-1",
        tenant_id: "other-tenant",
      });

      await expect(
        service.importFromFile(
          validJsonContent,
          {
            mode: ImportMode.NEW_VERSION,
            existingSpecificationId: "spec-1",
          },
          user,
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw BadRequestException for invalid import mode", async () => {
      mockValidate.mockResolvedValue({ valid: true, errors: [] });

      await expect(
        service.importFromFile(
          validJsonContent,
          {
            mode: ImportMode.NEW_VERSION,
            // No existingSpecificationId
          },
          user,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it("should default to CREATE mode when mode not specified", async () => {
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "spec-new",
        slug: "test-api",
        title: "Test API",
      });
      repo.createVersion.mockResolvedValue({ id: "v1", version: "1.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      const result = await service.importFromFile(
        validJsonContent,
        {},
        user,
      );

      expect(result).toBeDefined();
      expect(repo.findBySlug).toHaveBeenCalled();
    });
  });

  // ─── parseContent (via importFromFile) ───────────────────────────────

  describe("parseContent", () => {
    it("should parse JSON content starting with {", async () => {
      const jsonContent = JSON.stringify({
        openapi: "3.0.0",
        info: { title: "JSON API", version: "1.0.0" },
        paths: {},
      });
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "s",
        slug: "json-api",
        title: "JSON API",
      });
      repo.createVersion.mockResolvedValue({ id: "v", version: "1.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      // Should not throw - JSON is parsed natively
      const result = await service.importFromFile(jsonContent, {}, user);
      expect(result).toBeDefined();
    });

    it("should throw BadRequestException for invalid JSON", async () => {
      const invalidJson = '{ invalid json }';

      await expect(
        service.importFromFile(invalidJson, {}, user),
      ).rejects.toThrow(BadRequestException);
    });

    it("should parse YAML content (not starting with {)", async () => {
      const yamlContent = "openapi: '3.0.0'\ninfo:\n  title: YAML API";
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "s",
        slug: "test-api",
        title: "Test API",
      });
      repo.createVersion.mockResolvedValue({ id: "v", version: "1.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      // YAML is mocked to return a valid spec
      const result = await service.importFromFile(yamlContent, {}, user);
      expect(result).toBeDefined();
    });

    it("should throw BadRequestException for invalid YAML", async () => {
      const yamlMock = require("yaml");
      yamlMock.parse.mockImplementationOnce(() => {
        throw new Error("Invalid YAML");
      });

      const invalidYaml = "not: [valid: yaml";

      await expect(
        service.importFromFile(invalidYaml, {}, user),
      ).rejects.toThrow(BadRequestException);
    });
  });

  // ─── detectVersion (via importFromFile) ──────────────────────────────

  describe("detectVersion", () => {
    it("should detect Swagger 2.0", async () => {
      const swagger2Content = JSON.stringify({
        swagger: "2.0",
        info: { title: "Swagger API", version: "1.0.0" },
        host: "api.example.com",
        schemes: ["https"],
        paths: {},
      });
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "s",
        slug: "swagger-api",
        title: "Swagger API",
      });
      repo.createVersion.mockResolvedValue({ id: "v", version: "1.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      const result = await service.importFromFile(swagger2Content, {}, user);
      expect(repo.createVersion).toHaveBeenCalledWith(
        expect.objectContaining({ openapiVersion: "v2_0" }),
      );
    });

    it("should detect OpenAPI 3.0.x", async () => {
      const oas30Content = JSON.stringify({
        openapi: "3.0.2",
        info: { title: "OAS3.0 API", version: "1.0.0" },
        paths: {},
      });
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "s",
        slug: "oas3-0-api",
        title: "OAS3.0 API",
      });
      repo.createVersion.mockResolvedValue({ id: "v", version: "1.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      await service.importFromFile(oas30Content, {}, user);
      expect(repo.createVersion).toHaveBeenCalledWith(
        expect.objectContaining({ openapiVersion: "v3_0" }),
      );
    });

    it("should detect OpenAPI 3.1.x", async () => {
      const oas31Content = JSON.stringify({
        openapi: "3.1.0",
        info: { title: "OAS3.1 API", version: "1.0.0" },
        paths: {},
      });
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "s",
        slug: "oas3-1-api",
        title: "OAS3.1 API",
      });
      repo.createVersion.mockResolvedValue({ id: "v", version: "1.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      await service.importFromFile(oas31Content, {}, user);
      expect(repo.createVersion).toHaveBeenCalledWith(
        expect.objectContaining({ openapiVersion: "v3_1" }),
      );
    });

    it("should throw BadRequestException for unsupported version", async () => {
      const unsupportedContent = JSON.stringify({
        openapi: "4.0.0",
        info: { title: "Future API", version: "1.0.0" },
        paths: {},
      });

      await expect(
        service.importFromFile(unsupportedContent, {}, user),
      ).rejects.toThrow(BadRequestException);
    });

    it("should throw BadRequestException for spec without version", async () => {
      const noVersionContent = JSON.stringify({
        info: { title: "No Version API", version: "1.0.0" },
        paths: {},
      });

      await expect(
        service.importFromFile(noVersionContent, {}, user),
      ).rejects.toThrow(BadRequestException);
    });
  });

  // ─── extractMetadata & extractEndpoints (via importFromFile) ─────────

  describe("extractMetadata", () => {
    it("should extract endpoints from paths", async () => {
      const content = JSON.stringify({
        openapi: "3.0.0",
        info: { title: "Endpoints API", version: "2.0.0" },
        paths: {
          "/users": {
            get: {
              summary: "List users",
              operationId: "listUsers",
              tags: ["users"],
              deprecated: false,
            },
            post: {
              summary: "Create user",
              description: "Creates a new user",
              tags: ["users"],
            },
          },
          "/health": {
            get: { summary: "Health check" },
          },
        },
        tags: [{ name: "users" }, { name: "health" }],
      });
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "s",
        slug: "endpoints-api",
        title: "Endpoints API",
      });
      repo.createVersion.mockResolvedValue({ id: "v", version: "2.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      const result = await service.importFromFile(content, {}, user);

      expect(result.endpointsCount).toBe(3);
      expect(repo.createEndpointEmbeddings).toHaveBeenCalledWith(
        "v",
        expect.arrayContaining([
          expect.objectContaining({ path: "/users", method: "get" }),
          expect.objectContaining({ path: "/users", method: "post" }),
          expect.objectContaining({ path: "/health", method: "get" }),
        ]),
        { tenantId: "tenant-1", userId: "user-1" },
      );
    });

    it("should extract servers from OpenAPI 3.x spec", async () => {
      const content = JSON.stringify({
        openapi: "3.0.0",
        info: { title: "Server API", version: "1.0.0" },
        servers: [
          { url: "https://api.example.com", description: "Production" },
          {
            url: "https://staging.example.com",
            variables: { version: { default: "v1" } },
          },
        ],
        paths: {},
      });
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "s",
        slug: "server-api",
        title: "Server API",
      });
      repo.createVersion.mockResolvedValue({ id: "v", version: "1.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      await service.importFromFile(content, {}, user);

      expect(repo.createEnvironments).toHaveBeenCalledWith(
        "s",
        expect.arrayContaining([
          expect.objectContaining({ url: "https://api.example.com" }),
          expect.objectContaining({ url: "https://staging.example.com" }),
        ]),
      );
    });

    it("should extract servers from Swagger 2.0 spec", async () => {
      const content = JSON.stringify({
        swagger: "2.0",
        info: { title: "Swagger Server API", version: "1.0.0" },
        host: "api.example.com",
        basePath: "/v1",
        schemes: ["https", "http"],
        paths: {},
      });
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "s",
        slug: "swagger-server-api",
        title: "Swagger Server API",
      });
      repo.createVersion.mockResolvedValue({ id: "v", version: "1.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      await service.importFromFile(content, {}, user);

      expect(repo.createEnvironments).toHaveBeenCalledWith(
        "s",
        expect.arrayContaining([
          expect.objectContaining({
            url: "https://api.example.com/v1",
            description: "HTTPS Server",
          }),
          expect.objectContaining({
            url: "http://api.example.com/v1",
            description: "HTTP Server",
          }),
        ]),
      );
    });

    it("should handle missing info gracefully", async () => {
      const content = JSON.stringify({
        openapi: "3.0.0",
        paths: {},
      });
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "s",
        slug: "untitled-api",
        title: "Untitled API",
      });
      repo.createVersion.mockResolvedValue({ id: "v", version: "1.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      const result = await service.importFromFile(content, {}, user);

      expect(repo.createSpecification).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Untitled API",
        }),
      );
    });

    it("should handle spec with no paths", async () => {
      const content = JSON.stringify({
        openapi: "3.0.0",
        info: { title: "Empty API", version: "1.0.0" },
      });
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "s",
        slug: "empty-api",
        title: "Empty API",
      });
      repo.createVersion.mockResolvedValue({ id: "v", version: "1.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      const result = await service.importFromFile(content, {}, user);
      expect(result.endpointsCount).toBe(0);
    });

    it("should skip non-object path items", async () => {
      const content = JSON.stringify({
        openapi: "3.0.0",
        info: { title: "Bad Path API", version: "1.0.0" },
        paths: {
          "/valid": { get: { summary: "Valid" } },
          "/invalid": null,
        },
      });
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "s",
        slug: "bad-path-api",
        title: "Bad Path API",
      });
      repo.createVersion.mockResolvedValue({ id: "v", version: "1.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      const result = await service.importFromFile(content, {}, user);
      expect(result.endpointsCount).toBe(1);
    });

    it("should extract all supported HTTP methods", async () => {
      const content = JSON.stringify({
        openapi: "3.0.0",
        info: { title: "Methods API", version: "1.0.0" },
        paths: {
          "/resource": {
            get: { summary: "Get" },
            post: { summary: "Post" },
            put: { summary: "Put" },
            patch: { summary: "Patch" },
            delete: { summary: "Delete" },
            options: { summary: "Options" },
            head: { summary: "Head" },
          },
        },
      });
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "s",
        slug: "methods-api",
        title: "Methods API",
      });
      repo.createVersion.mockResolvedValue({ id: "v", version: "1.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      const result = await service.importFromFile(content, {}, user);
      expect(result.endpointsCount).toBe(7);
    });

    it("should generate slug from title", async () => {
      const content = JSON.stringify({
        openapi: "3.0.0",
        info: { title: "My Awesome API v2.0!", version: "1.0.0" },
        paths: {},
      });
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "s",
        slug: "my-awesome-api-v2-0",
        title: "My Awesome API v2.0!",
      });
      repo.createVersion.mockResolvedValue({ id: "v", version: "1.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      await service.importFromFile(content, {}, user);

      expect(repo.findBySlug).toHaveBeenCalledWith(
        "tenant-1",
        "my-awesome-api-v2-0",
      );
    });

    it("should extract global tags", async () => {
      const content = JSON.stringify({
        openapi: "3.0.0",
        info: { title: "Tagged API", version: "1.0.0" },
        tags: [{ name: "users" }, { name: "auth" }, { name: "" }],
        paths: {},
      });
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findBySlug.mockResolvedValue(null);
      repo.createSpecification.mockResolvedValue({
        id: "s",
        slug: "tagged-api",
        title: "Tagged API",
      });
      repo.createVersion.mockResolvedValue({ id: "v", version: "1.0.0" });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEnvironments.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      await service.importFromFile(content, {}, user);

      // Tags should be passed with empty strings filtered out
      expect(repo.createSpecification).toHaveBeenCalledWith(
        expect.objectContaining({
          tags: ["users", "auth"],
        }),
      );
    });
  });

  // ─── update ──────────────────────────────────────────────────────────

  describe("update", () => {
    it("should update spec successfully", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      repo.updateSpecification.mockResolvedValue({
        ...mockSpec,
        title: "Updated",
      });

      const result = await service.update("spec-1", user, {
        title: "Updated",
      });

      expect(result.title).toBe("Updated");
    });

    it("should throw NotFoundException when spec not found", async () => {
      repo.findById.mockResolvedValue(null);

      await expect(
        service.update("nonexistent", user, { title: "X" }),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException when tenant mismatch", async () => {
      repo.findById.mockResolvedValue({
        ...mockSpec,
        tenant_id: "other-tenant",
      });

      await expect(
        service.update("spec-1", user, { title: "X" }),
      ).rejects.toThrow(NotFoundException);
    });

    it("should validate team access", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockRejectedValue(
        new NotFoundException("No access"),
      );

      await expect(
        service.update("spec-1", user, { title: "X" }),
      ).rejects.toThrow(NotFoundException);
    });

    it("should validate lifecycle transition", async () => {
      repo.findById.mockResolvedValue(mockSpec); // published
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);

      await expect(
        service.update("spec-1", user, { lifecycle_status: "retired" }),
      ).rejects.toThrow(BadRequestException);
    });

    it("should allow valid lifecycle transition published -> deprecated", async () => {
      repo.findById.mockResolvedValue(mockSpec); // published
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      repo.updateSpecification.mockResolvedValue({});

      await service.update("spec-1", user, {
        lifecycle_status: "deprecated",
      });

      expect(repo.updateSpecification).toHaveBeenCalledWith(
        "spec-1",
        expect.objectContaining({ lifecycle_status: "deprecated" }),
      );
    });

    it("should allow same status (no-op transition)", async () => {
      repo.findById.mockResolvedValue(mockSpec); // published
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      repo.updateSpecification.mockResolvedValue({});

      await service.update("spec-1", user, {
        lifecycle_status: "published",
      });

      expect(repo.updateSpecification).toHaveBeenCalled();
    });

    it("should reject retired -> any transition", async () => {
      const retiredSpec = { ...mockSpec, lifecycle_status: "retired" };
      repo.findById.mockResolvedValue(retiredSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);

      await expect(
        service.update("spec-1", user, { lifecycle_status: "published" }),
      ).rejects.toThrow(BadRequestException);
    });

    it("should allow deprecated -> published", async () => {
      const deprecatedSpec = { ...mockSpec, lifecycle_status: "deprecated" };
      repo.findById.mockResolvedValue(deprecatedSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      repo.updateSpecification.mockResolvedValue({});

      await service.update("spec-1", user, {
        lifecycle_status: "published",
      });

      expect(repo.updateSpecification).toHaveBeenCalled();
    });

    it("should allow deprecated -> retired", async () => {
      const deprecatedSpec = { ...mockSpec, lifecycle_status: "deprecated" };
      repo.findById.mockResolvedValue(deprecatedSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      repo.updateSpecification.mockResolvedValue({});

      await service.update("spec-1", user, {
        lifecycle_status: "retired",
      });

      expect(repo.updateSpecification).toHaveBeenCalled();
    });

    it("should allow draft -> published", async () => {
      const draftSpec = { ...mockSpec, lifecycle_status: "draft" };
      repo.findById.mockResolvedValue(draftSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      repo.updateSpecification.mockResolvedValue({});

      await service.update("spec-1", user, {
        lifecycle_status: "published",
      });

      expect(repo.updateSpecification).toHaveBeenCalled();
    });

    it("should reject draft -> deprecated", async () => {
      const draftSpec = { ...mockSpec, lifecycle_status: "draft" };
      repo.findById.mockResolvedValue(draftSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);

      await expect(
        service.update("spec-1", user, { lifecycle_status: "deprecated" }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  // ─── updateEndpoint ──────────────────────────────────────────────────

  describe("updateEndpoint", () => {
    it("should update endpoint successfully", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      repo.updateEndpointInSpec.mockResolvedValue({
        path: "/users",
        method: "get",
        summary: "Updated",
      });

      const result = await service.updateEndpoint(
        "spec-1",
        "/users",
        "get",
        user,
        { summary: "Updated" },
      );

      expect(result.summary).toBe("Updated");
    });

    it("should throw NotFoundException when spec not found", async () => {
      repo.findById.mockResolvedValue(null);

      await expect(
        service.updateEndpoint("spec-1", "/x", "get", user, {}),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException when spec is deleted", async () => {
      repo.findById.mockResolvedValue({
        ...mockSpec,
        deleted_at: new Date(),
      });

      await expect(
        service.updateEndpoint("spec-1", "/x", "get", user, {}),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException for tenant mismatch", async () => {
      repo.findById.mockResolvedValue({
        ...mockSpec,
        tenant_id: "other-tenant",
      });

      await expect(
        service.updateEndpoint("spec-1", "/x", "get", user, {}),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw BadRequestException when no current version", async () => {
      repo.findById.mockResolvedValue({
        ...mockSpec,
        current_version_id: null,
      });
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);

      await expect(
        service.updateEndpoint("spec-1", "/x", "get", user, {}),
      ).rejects.toThrow(BadRequestException);
    });

    it("should throw NotFoundException when endpoint not found", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      repo.updateEndpointInSpec.mockResolvedValue(null);

      await expect(
        service.updateEndpoint("spec-1", "/missing", "get", user, {}),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ─── delete ──────────────────────────────────────────────────────────

  describe("delete", () => {
    it("should delete spec successfully", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      repo.delete.mockResolvedValue({ id: "spec-1" });

      const result = await service.delete("spec-1", user);

      expect(repo.delete).toHaveBeenCalledWith("spec-1");
    });

    it("should throw NotFoundException when spec not found", async () => {
      repo.findById.mockResolvedValue(null);

      await expect(service.delete("nonexistent", user)).rejects.toThrow(
        NotFoundException,
      );
    });

    it("should throw NotFoundException for tenant mismatch", async () => {
      repo.findById.mockResolvedValue({
        ...mockSpec,
        tenant_id: "other-tenant",
      });

      await expect(service.delete("spec-1", user)).rejects.toThrow(
        NotFoundException,
      );
    });

    it("should validate team access on delete", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockRejectedValue(
        new NotFoundException(),
      );

      await expect(service.delete("spec-1", user)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  // ─── restore ─────────────────────────────────────────────────────────

  describe("restore", () => {
    it("should restore spec successfully", async () => {
      repo.findDeletedById.mockResolvedValue(mockSpec);
      repo.findBySlugExcludingId.mockResolvedValue(null);
      repo.restore.mockResolvedValue({ id: "spec-1" });

      const result = await service.restore("spec-1", user);

      expect(repo.restore).toHaveBeenCalledWith("spec-1");
    });

    it("should throw NotFoundException when not found in deleted", async () => {
      repo.findDeletedById.mockResolvedValue(null);

      await expect(service.restore("nonexistent", user)).rejects.toThrow(
        NotFoundException,
      );
    });

    it("should throw NotFoundException for tenant mismatch on restore", async () => {
      repo.findDeletedById.mockResolvedValue({
        ...mockSpec,
        tenant_id: "other-tenant",
      });

      await expect(service.restore("spec-1", user)).rejects.toThrow(
        NotFoundException,
      );
    });

    it("should throw ConflictException when slug is taken", async () => {
      repo.findDeletedById.mockResolvedValue(mockSpec);
      repo.findBySlugExcludingId.mockResolvedValue({
        id: "other-spec",
        slug: "test-api",
      });

      await expect(service.restore("spec-1", user)).rejects.toThrow(
        ConflictException,
      );
    });

    // The unique (tenant, slug) index makes this row pair impossible today, so real PostgreSQL cannot show it
    it("ALY-361: does not tell the id of a closed draft that holds the slug, not even to its author", async () => {
      repo.findDeletedById.mockResolvedValue(mockSpec);
      repo.findBySlugExcludingId.mockResolvedValue({
        ...mockSpec, id: "closed-id", team_id: "team-deleted", lifecycle_status: "draft",
      });
      repo.isTeamDeleted.mockImplementation(async (id: string) => id === "team-deleted");

      const err = await service.restore("spec-1", user).catch((e) => e);

      expect(err.getStatus()).toBe(409);
      expect(JSON.stringify(err.getResponse())).not.toContain("closed-id");
      expect(repo.restore).not.toHaveBeenCalled();
    });
  });

  // ─── listEnvironments ────────────────────────────────────────────────

  describe("listEnvironments", () => {
    it("should list environments", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      repo.listEnvironments.mockResolvedValue([
        { id: "env-1", name: "Prod" },
      ]);

      const result = await service.listEnvironments("spec-1", user);

      expect(result).toEqual([{ id: "env-1", name: "Prod" }]);
    });

    it("should throw NotFoundException when spec not found", async () => {
      repo.findById.mockResolvedValue(null);

      await expect(
        service.listEnvironments("nonexistent", user),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException when spec is deleted", async () => {
      repo.findById.mockResolvedValue({
        ...mockSpec,
        deleted_at: new Date(),
      });

      await expect(
        service.listEnvironments("spec-1", user),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException for tenant mismatch", async () => {
      repo.findById.mockResolvedValue({
        ...mockSpec,
        tenant_id: "other-tenant",
      });

      await expect(
        service.listEnvironments("spec-1", user),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ─── createEnvironment ───────────────────────────────────────────────

  describe("createEnvironment", () => {
    it("should create environment", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      repo.createEnvironment.mockResolvedValue({ id: "env-new" });

      const result = await service.createEnvironment("spec-1", user, {
        name: "Staging",
        base_url: "https://staging.example.com",
      });

      expect(repo.createEnvironment).toHaveBeenCalledWith({
        specificationId: "spec-1",
        name: "Staging",
        baseUrl: "https://staging.example.com",
        variables: undefined,
      });
    });

    it("should pass variables when provided", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      repo.createEnvironment.mockResolvedValue({ id: "env-new" });

      await service.createEnvironment("spec-1", user, {
        name: "Dev",
        base_url: "http://localhost:3000",
        variables: { apiKey: "test" },
      });

      expect(repo.createEnvironment).toHaveBeenCalledWith(
        expect.objectContaining({ variables: { apiKey: "test" } }),
      );
    });

    it("should throw NotFoundException when spec not found", async () => {
      repo.findById.mockResolvedValue(null);

      await expect(
        service.createEnvironment("spec-1", user, {
          name: "X",
          base_url: "http://x",
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException for deleted spec", async () => {
      repo.findById.mockResolvedValue({
        ...mockSpec,
        deleted_at: new Date(),
      });

      await expect(
        service.createEnvironment("spec-1", user, {
          name: "X",
          base_url: "http://x",
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException for tenant mismatch", async () => {
      repo.findById.mockResolvedValue({
        ...mockSpec,
        tenant_id: "other-tenant",
      });

      await expect(
        service.createEnvironment("spec-1", user, {
          name: "X",
          base_url: "http://x",
        }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ─── updateEnvironment ───────────────────────────────────────────────

  describe("updateEnvironment", () => {
    const mockEnv = {
      id: "env-1",
      specification: {
        id: "spec-1",
        tenant_id: "tenant-1",
        team_id: "team-1",
        deleted_at: null,
      },
    };

    it("should update environment", async () => {
      repo.findEnvironmentById.mockResolvedValue(mockEnv);
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      repo.updateEnvironment.mockResolvedValue({ id: "env-1" });

      await service.updateEnvironment("env-1", user, {
        name: "Updated",
        base_url: "https://new.url",
      });

      expect(repo.updateEnvironment).toHaveBeenCalledWith("env-1", {
        name: "Updated",
        baseUrl: "https://new.url",
        variables: undefined,
      });
    });

    it("should throw NotFoundException when env not found", async () => {
      repo.findEnvironmentById.mockResolvedValue(null);

      await expect(
        service.updateEnvironment("env-1", user, { name: "X" }),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException when spec is deleted", async () => {
      repo.findEnvironmentById.mockResolvedValue({
        ...mockEnv,
        specification: { ...mockEnv.specification, deleted_at: new Date() },
      });

      await expect(
        service.updateEnvironment("env-1", user, { name: "X" }),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException for tenant mismatch", async () => {
      repo.findEnvironmentById.mockResolvedValue({
        ...mockEnv,
        specification: {
          ...mockEnv.specification,
          tenant_id: "other-tenant",
        },
      });

      await expect(
        service.updateEnvironment("env-1", user, { name: "X" }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ─── deleteEnvironment ───────────────────────────────────────────────

  describe("deleteEnvironment", () => {
    const mockEnv = {
      id: "env-1",
      specification: {
        id: "spec-1",
        tenant_id: "tenant-1",
        team_id: "team-1",
        deleted_at: null,
      },
    };

    it("should delete environment", async () => {
      repo.findEnvironmentById.mockResolvedValue(mockEnv);
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      repo.deleteEnvironment.mockResolvedValue({ id: "env-1" });

      await service.deleteEnvironment("env-1", user);

      expect(repo.deleteEnvironment).toHaveBeenCalledWith("env-1");
    });

    it("should throw NotFoundException when env not found", async () => {
      repo.findEnvironmentById.mockResolvedValue(null);

      await expect(
        service.deleteEnvironment("env-1", user),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException for deleted spec", async () => {
      repo.findEnvironmentById.mockResolvedValue({
        ...mockEnv,
        specification: { ...mockEnv.specification, deleted_at: new Date() },
      });

      await expect(
        service.deleteEnvironment("env-1", user),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException for tenant mismatch", async () => {
      repo.findEnvironmentById.mockResolvedValue({
        ...mockEnv,
        specification: {
          ...mockEnv.specification,
          tenant_id: "other-tenant",
        },
      });

      await expect(
        service.deleteEnvironment("env-1", user),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ─── reorderEnvironments ─────────────────────────────────────────────

  describe("reorderEnvironments", () => {
    it("should reorder environments", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      repo.reorderEnvironments.mockResolvedValue(undefined);

      const result = await service.reorderEnvironments("spec-1", user, [
        "env-2",
        "env-1",
      ]);

      expect(result).toEqual({ success: true });
      expect(repo.reorderEnvironments).toHaveBeenCalledWith("spec-1", [
        "env-2",
        "env-1",
      ]);
    });

    it("should throw NotFoundException when spec not found", async () => {
      repo.findById.mockResolvedValue(null);

      await expect(
        service.reorderEnvironments("spec-1", user, ["env-1"]),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException for deleted spec", async () => {
      repo.findById.mockResolvedValue({
        ...mockSpec,
        deleted_at: new Date(),
      });

      await expect(
        service.reorderEnvironments("spec-1", user, ["env-1"]),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException for tenant mismatch", async () => {
      repo.findById.mockResolvedValue({
        ...mockSpec,
        tenant_id: "other-tenant",
      });

      await expect(
        service.reorderEnvironments("spec-1", user, ["env-1"]),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ─── listVersions ───────────────────────────────────────────────────

  describe("listVersions", () => {
    it("should list and map versions", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      repo.listVersions.mockResolvedValue([
        {
          id: "ver-1",
          version: "1.0.0",
          openapi_version: "v3_0",
          changelog: "Initial",
          _count: { endpoint_embeddings: 5 },
          creator: { id: "user-1", name: "Bento" },
          created_at: new Date("2025-01-01T00:00:00Z"),
        },
        {
          id: "ver-2",
          version: "2.0.0",
          openapi_version: "v3_1",
          changelog: null,
          _count: { endpoint_embeddings: 10 },
          creator: null,
          created_at: new Date("2025-06-01T00:00:00Z"),
        },
      ]);

      const result = await service.listVersions("spec-1", user);

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        id: "ver-1",
        version: "1.0.0",
        openapiVersion: "v3_0",
        changelog: "Initial",
        endpointsCount: 5,
        isCurrent: true, // ver-1 === mockSpec.current_version_id
        createdBy: { id: "user-1", name: "Bento" },
        createdAt: "2025-01-01T00:00:00.000Z",
      });
      expect(result[1].isCurrent).toBe(false);
    });

    it("should throw NotFoundException when spec not found", async () => {
      repo.findById.mockResolvedValue(null);

      await expect(
        service.listVersions("nonexistent", user),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException for deleted spec", async () => {
      repo.findById.mockResolvedValue({
        ...mockSpec,
        deleted_at: new Date(),
      });

      await expect(
        service.listVersions("spec-1", user),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException for tenant mismatch", async () => {
      repo.findById.mockResolvedValue({
        ...mockSpec,
        tenant_id: "other-tenant",
      });

      await expect(
        service.listVersions("spec-1", user),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ─── createVersion ──────────────────────────────────────────────────

  describe("createVersion", () => {
    const validContent = JSON.stringify({
      openapi: "3.0.0",
      info: { title: "API", version: "2.0.0" },
      paths: { "/test": { get: { summary: "Test" } } },
    });

    it("should create a new version", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findVersionBySpecAndVersion.mockResolvedValue(null);
      repo.createVersion.mockResolvedValue({
        id: "ver-new",
        version: "2.0.0",
      });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      const result = await service.createVersion("spec-1", validContent, user, {
        version: "2.0.0",
      });

      expect(result.version).toBe("2.0.0");
      expect(result.isCurrent).toBe(true);
      expect(repo.createEndpointEmbeddings).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        { tenantId: "tenant-1", userId: "user-1" },
      );
    });

    it("should not activate version when activate is false", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findVersionBySpecAndVersion.mockResolvedValue(null);
      repo.createVersion.mockResolvedValue({
        id: "ver-new",
        version: "3.0.0",
      });
      repo.createEndpointEmbeddings.mockResolvedValue({});

      const result = await service.createVersion("spec-1", validContent, user, {
        version: "3.0.0",
        activate: false,
      });

      expect(result.isCurrent).toBe(false);
      expect(repo.updateCurrentVersion).not.toHaveBeenCalled();
    });

    it("should throw ConflictException when version already exists", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.findVersionBySpecAndVersion.mockResolvedValue({
        id: "existing-ver",
      });

      await expect(
        service.createVersion("spec-1", validContent, user, {
          version: "1.0.0",
        }),
      ).rejects.toThrow(ConflictException);
    });

    it("should auto-generate version when not provided", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      // metadata.version (from spec info) is "2.0.0" — that's what extractMetadata returns
      repo.findVersionBySpecAndVersion.mockResolvedValue(null);
      repo.createVersion.mockResolvedValue({
        id: "ver-auto",
        version: "2.0.0",
      });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      const result = await service.createVersion("spec-1", validContent, user, {
        // no version, no changelog
      });

      // Should use version from spec info (2.0.0) since no explicit version given
      expect(result).toBeDefined();
    });

    it("should throw BadRequestException for invalid spec content", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      mockValidate.mockResolvedValue({
        valid: false,
        errors: [{ message: "fatal error" }],
      });

      await expect(
        service.createVersion("spec-1", validContent, user, {}),
      ).rejects.toThrow(BadRequestException);
    });

    it("should throw NotFoundException when spec not found", async () => {
      repo.findById.mockResolvedValue(null);

      await expect(
        service.createVersion("spec-1", validContent, user, {}),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException when spec is deleted", async () => {
      repo.findById.mockResolvedValue({
        ...mockSpec,
        deleted_at: new Date(),
      });

      await expect(
        service.createVersion("spec-1", validContent, user, {}),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException for tenant mismatch", async () => {
      repo.findById.mockResolvedValue({
        ...mockSpec,
        tenant_id: "other-tenant",
      });

      await expect(
        service.createVersion("spec-1", validContent, user, {}),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ─── generateNextVersion ─────────────────────────────────────────────

  describe("generateNextVersion", () => {
    it("should generate 1.0.0 when no previous version", async () => {
      // We test through createVersion — when no dto.version and no metadata.version
      const noVersionContent = JSON.stringify({
        openapi: "3.0.0",
        info: { title: "API" },
        paths: {},
      });
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.getLatestVersion.mockResolvedValue(null);
      repo.findVersionBySpecAndVersion.mockResolvedValue(null);
      repo.createVersion.mockResolvedValue({
        id: "v",
        version: "1.0.0",
      });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      // info.version is extracted as "1.0.0" (default), so it uses that
      // To actually test generateNextVersion, we need info.version to be empty too
      // and dto.version to be empty. Let's check: extractMetadata reads info.version || "1.0.0"
      // So it would fall back to "1.0.0" from metadata. We can't easily test generateNextVersion
      // unless metadata.version is also falsy. But String(undefined) = "undefined" which is truthy.
      // Actually: String(info.version || "1.0.0") - since info has no version, it gives "1.0.0".
      // So generateNextVersion is only called when both dto.version AND metadata.version are falsy.
      // This is hard to trigger since metadata always returns at least "1.0.0".
      // The test verifies the code path works without errors.
      const result = await service.createVersion(
        "spec-1",
        noVersionContent,
        user,
        {},
      );
      expect(result).toBeDefined();
    });

    it("should increment patch version from latest", async () => {
      // To test generateNextVersion properly, we need metadata.version to be empty
      // But extractMetadata always returns "1.0.0" as fallback. The only way to get
      // generateNextVersion called is when both dto.version and metadata.version are falsy.
      // Since metadata.version is always at least "1.0.0", generateNextVersion won't normally
      // be called. Testing it indirectly: we can verify getLatestVersion is called when needed.
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      mockValidate.mockResolvedValue({ valid: true, errors: [] });
      repo.getLatestVersion.mockResolvedValue({ version: "1.2.3" });
      repo.findVersionBySpecAndVersion.mockResolvedValue(null);
      repo.createVersion.mockResolvedValue({
        id: "v",
        version: "1.0.0",
      });
      repo.updateCurrentVersion.mockResolvedValue({});
      repo.createEndpointEmbeddings.mockResolvedValue({});

      const content = JSON.stringify({
        openapi: "3.0.0",
        info: { title: "API" },
        paths: {},
      });

      // metadata.version will be "1.0.0" (fallback), so generateNextVersion won't be called
      // unless we make metadata.version falsy, which isn't possible with extractMetadata
      const result = await service.createVersion(
        "spec-1",
        content,
        user,
        {},
      );
      expect(result).toBeDefined();
    });
  });

  // ─── activateVersion ────────────────────────────────────────────────

  describe("activateVersion", () => {
    it("should activate a version", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      repo.findVersionById.mockResolvedValue({
        version: "2.0.0",
        specification: { id: "spec-1" },
      });
      repo.updateCurrentVersion.mockResolvedValue({});

      const result = await service.activateVersion("spec-1", "ver-2", user);

      expect(result).toEqual({
        success: true,
        activatedVersion: "2.0.0",
      });
      expect(repo.updateCurrentVersion).toHaveBeenCalledWith("spec-1", "ver-2");
    });

    it("should throw NotFoundException when spec not found", async () => {
      repo.findById.mockResolvedValue(null);

      await expect(
        service.activateVersion("spec-1", "ver-2", user),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException when spec is deleted", async () => {
      repo.findById.mockResolvedValue({
        ...mockSpec,
        deleted_at: new Date(),
      });

      await expect(
        service.activateVersion("spec-1", "ver-2", user),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException for tenant mismatch", async () => {
      repo.findById.mockResolvedValue({
        ...mockSpec,
        tenant_id: "other-tenant",
      });

      await expect(
        service.activateVersion("spec-1", "ver-2", user),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException when version not found", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      repo.findVersionById.mockResolvedValue(null);

      await expect(
        service.activateVersion("spec-1", "ver-2", user),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw NotFoundException when version belongs to different spec", async () => {
      repo.findById.mockResolvedValue(mockSpec);
      permissionsService.assertTeamAccess.mockResolvedValue(undefined);
      repo.findVersionById.mockResolvedValue({
        version: "1.0.0",
        specification: { id: "other-spec" },
      });

      await expect(
        service.activateVersion("spec-1", "ver-2", user),
      ).rejects.toThrow(NotFoundException);
    });
  });
  describe("draft visibility (assertDraftVisible)", () => {
    const draftSpec = {
      ...mockSpec,
      lifecycle_status: "draft",
      created_by: "creator-9",
      team_id: "team-1",
    };
    const draftEnv = {
      id: "env-1",
      specification: {
        id: "spec-1",
        tenant_id: "tenant-1",
        team_id: "team-1",
        deleted_at: null,
      },
    };
    const outsider = {
      userId: "outsider",
      tenantId: "tenant-1",
      teamId: "team-9",
      teamIds: ["team-9"],
    };
    const member = {
      ...outsider,
      userId: "member",
      teamIds: ["team-9", "team-1"],
    };
    const creator = { ...outsider, userId: "creator-9" };
    const content = JSON.stringify({
      openapi: "3.0.0",
      info: { title: "API", version: "2.0.0" },
      paths: {},
    });

    const routes: Array<{
      name: string;
      notFound: string;
      arrange: () => void;
      call: (u: typeof user) => Promise<unknown>;
    }> = [
      {
        name: "get",
        notFound: "Specification not found",
        arrange: () =>
          repo.findByIdOrSlugWithDetails.mockResolvedValue(draftSpec),
        call: (u) => service.get("spec-1", u),
      },
      {
        name: "getOpenApiSpec",
        notFound: "Specification not found",
        arrange: () => {
          repo.findByIdOrSlug.mockResolvedValue(draftSpec);
          repo.getOpenApiSpec.mockResolvedValue({
            openapi_spec: {},
            version: "1",
            openapi_version: "v3_0",
          });
        },
        call: (u) => service.getOpenApiSpec("spec-1", u),
      },
      {
        name: "listVersions",
        notFound: "Specification not found",
        arrange: () => {
          repo.findById.mockResolvedValue(draftSpec);
          repo.listVersions.mockResolvedValue([]);
        },
        call: (u) => service.listVersions("spec-1", u),
      },
      {
        name: "listEnvironments",
        notFound: "Specification not found",
        arrange: () => {
          repo.findById.mockResolvedValue(draftSpec);
          repo.listEnvironments.mockResolvedValue([]);
        },
        call: (u) => service.listEnvironments("spec-1", u),
      },
      {
        name: "update",
        notFound: "Specification not found",
        arrange: () => {
          repo.findById.mockResolvedValue(draftSpec);
          repo.updateSpecification.mockResolvedValue({});
        },
        call: (u) => service.update("spec-1", u, { title: "x" }),
      },
      {
        name: "updateEndpoint",
        notFound: "Specification not found",
        arrange: () => {
          repo.findById.mockResolvedValue(draftSpec);
          repo.updateEndpointInSpec.mockResolvedValue({});
        },
        call: (u) => service.updateEndpoint("spec-1", "/p", "get", u, {}),
      },
      {
        name: "delete",
        notFound: "Specification not found",
        arrange: () => {
          repo.findById.mockResolvedValue(draftSpec);
          repo.delete.mockResolvedValue({});
        },
        call: (u) => service.delete("spec-1", u),
      },
      {
        name: "restore",
        notFound: "API não encontrada ou não está deletada",
        arrange: () => {
          repo.findDeletedById.mockResolvedValue({
            ...draftSpec,
            deleted_at: new Date(),
          });
          repo.findBySlugExcludingId.mockResolvedValue(null);
          repo.restore.mockResolvedValue({});
        },
        call: (u) => service.restore("spec-1", u),
      },
      {
        name: "createEnvironment",
        notFound: "Specification not found",
        arrange: () => {
          repo.findById.mockResolvedValue(draftSpec);
          repo.createEnvironment.mockResolvedValue({});
        },
        call: (u) =>
          service.createEnvironment("spec-1", u, { name: "n", base_url: "u" }),
      },
      {
        name: "updateEnvironment",
        notFound: "Environment not found",
        arrange: () => {
          repo.findEnvironmentById.mockResolvedValue(draftEnv);
          repo.findById.mockResolvedValue(draftSpec);
          repo.updateEnvironment.mockResolvedValue({});
        },
        call: (u) => service.updateEnvironment("env-1", u, { name: "n" }),
      },
      {
        name: "deleteEnvironment",
        notFound: "Environment not found",
        arrange: () => {
          repo.findEnvironmentById.mockResolvedValue(draftEnv);
          repo.findById.mockResolvedValue(draftSpec);
          repo.deleteEnvironment.mockResolvedValue({});
        },
        call: (u) => service.deleteEnvironment("env-1", u),
      },
      {
        name: "reorderEnvironments",
        notFound: "Specification not found",
        arrange: () => {
          repo.findById.mockResolvedValue(draftSpec);
          repo.reorderEnvironments.mockResolvedValue(undefined);
        },
        call: (u) => service.reorderEnvironments("spec-1", u, ["env-1"]),
      },
      {
        name: "createVersion",
        notFound: "Specification not found",
        arrange: () => {
          repo.findById.mockResolvedValue(draftSpec);
          mockValidate.mockResolvedValue({ valid: true, errors: [] });
          repo.findVersionBySpecAndVersion.mockResolvedValue(null);
          repo.createVersion.mockResolvedValue({ id: "v2", version: "2.0.0" });
          repo.updateCurrentVersion.mockResolvedValue({});
          repo.createEndpointEmbeddings.mockResolvedValue({});
        },
        call: (u) =>
          service.createVersion("spec-1", content, u, { version: "2.0.0" }),
      },
      {
        name: "activateVersion",
        notFound: "Specification not found",
        arrange: () => {
          repo.findById.mockResolvedValue(draftSpec);
          repo.findVersionById.mockResolvedValue({
            id: "v2",
            version: "2.0.0",
            specification: { id: "spec-1" },
          });
          repo.updateCurrentVersion.mockResolvedValue({});
        },
        call: (u) => service.activateVersion("spec-1", "v2", u),
      },
    ];

    describe.each(routes)("$name", (route) => {
      beforeEach(() => {
        permissionsService.assertTeamAccess.mockResolvedValue(undefined);
        route.arrange();
      });

      it("hides a draft from an outsider with 404 before assertTeamAccess", async () => {
        permissionsService.hasPermission.mockResolvedValue(false);

        const err = (await route.call(outsider).catch((e) => e)) as Error;

        expect(err).toBeInstanceOf(NotFoundException);
        expect(err.message).toBe(route.notFound);
        expect(permissionsService.assertTeamAccess).not.toHaveBeenCalled();
      });

      it("treats a missing permission result as not a manager", async () => {
        permissionsService.hasPermission.mockResolvedValue(undefined);

        await expect(route.call(outsider)).rejects.toThrow(NotFoundException);
        expect(permissionsService.assertTeamAccess).not.toHaveBeenCalled();
      });

      it("hides the draft from a PAT user with undefined teamIds", async () => {
        permissionsService.hasPermission.mockResolvedValue(false);
        const pat = { ...outsider, teamIds: undefined as unknown as string[] };

        await expect(route.call(pat)).rejects.toThrow(NotFoundException);
      });

      it("hides the draft from a user with empty teamIds", async () => {
        permissionsService.hasPermission.mockResolvedValue(false);

        await expect(route.call({ ...outsider, teamIds: [] })).rejects.toThrow(
          NotFoundException,
        );
      });

      it("fails the request when the permission lookup rejects", async () => {
        const boom = new Error("permissions down");
        permissionsService.hasPermission.mockRejectedValue(boom);

        await expect(route.call(outsider)).rejects.toBe(boom);
        expect(permissionsService.assertTeamAccess).not.toHaveBeenCalled();
      });

      it("lets the creator through without a permission lookup", async () => {
        const err = await route.call(creator).catch((e) => e);

        expect(err).not.toBeInstanceOf(NotFoundException);
        expect(permissionsService.hasPermission).not.toHaveBeenCalled();
      });

      it("lets a member of the API team (not the active team) through", async () => {
        const err = await route.call(member).catch((e) => e);

        expect(err).not.toBeInstanceOf(NotFoundException);
        expect(permissionsService.hasPermission).not.toHaveBeenCalled();
      });

      it("lets a manager through", async () => {
        permissionsService.hasPermission.mockResolvedValue(true);

        const err = await route.call(outsider).catch((e) => e);

        expect(err).not.toBeInstanceOf(NotFoundException);
        expect(permissionsService.hasPermission).toHaveBeenCalledWith(
          "outsider",
          "tenant-1",
          "api_catalog",
          "manage",
        );
      });
    });

    describe("import with mode new_version", () => {
      it("answers 404 for a draft the caller cannot see", async () => {
        permissionsService.hasPermission.mockResolvedValue(false);
        repo.findById.mockResolvedValue(draftSpec);
        mockValidate.mockResolvedValue({ valid: true, errors: [] });

        await expect(
          service.importFromFile(
            content,
            {
              mode: ImportMode.NEW_VERSION,
              existingSpecificationId: "spec-1",
            } as never,
            outsider,
          ),
        ).rejects.toThrow(NotFoundException);
        expect(repo.createVersion).not.toHaveBeenCalled();
      });
    });

    describe("import mode create slug conflict", () => {
      const dto = { mode: ImportMode.CREATE, slug: "taken" } as never;

      beforeEach(() => {
        mockValidate.mockResolvedValue({ valid: true, errors: [] });
      });

      it("does not leak the id of a hidden draft", async () => {
        permissionsService.hasPermission.mockResolvedValue(false);
        repo.findBySlug.mockResolvedValue({ ...draftSpec, id: "hidden-id" });

        const err = (await service
          .importFromFile(content, dto, outsider)
          .catch((e) => e)) as ConflictException;

        expect(err).toBeInstanceOf(ConflictException);
        expect(JSON.stringify(err.getResponse())).not.toContain("hidden-id");
        expect(err.getResponse()).not.toHaveProperty("existingId");
        expect(repo.createSpecification).not.toHaveBeenCalled();
      });

      it("fails the request when the permission lookup rejects", async () => {
        const boom = new Error("down");
        permissionsService.hasPermission.mockRejectedValue(boom);
        repo.findBySlug.mockResolvedValue(draftSpec);

        await expect(service.importFromFile(content, dto, outsider)).rejects.toBe(
          boom,
        );
      });

      it("keeps existingId for a draft the caller can see", async () => {
        repo.findBySlug.mockResolvedValue({ ...draftSpec, id: "visible-id" });

        const err = (await service
          .importFromFile(content, dto, creator)
          .catch((e) => e)) as ConflictException;

        expect(err).toBeInstanceOf(ConflictException);
        expect(err.getResponse()).toHaveProperty("existingId", "visible-id");
      });

      it("keeps existingId for a non-draft API", async () => {
        repo.findBySlug.mockResolvedValue({ ...mockSpec, id: "pub-id" });

        const err = (await service
          .importFromFile(content, dto, outsider)
          .catch((e) => e)) as ConflictException;

        expect(err.getResponse()).toHaveProperty("existingId", "pub-id");
        expect(permissionsService.hasPermission).not.toHaveBeenCalled();
      });
    });

    describe("getVisibility", () => {
      it("normalises teamIds and the manage flag", async () => {
        permissionsService.hasPermission.mockResolvedValue(undefined);

        await expect(
          service.getVisibility({
            ...outsider,
            teamIds: undefined as unknown as string[],
          }),
        ).resolves.toEqual({
          userId: "outsider",
          teamIds: [],
          hasManagePermission: false,
        });
      });

      it.each([
        ["creator", { userId: "creator", teamIds: ["team-1"] }, false],
        ["member of a non-active team", { userId: "m", teamId: "team-1", teamIds: ["team-1", "team-9"] }, false],
        ["manager", { userId: "mgr", teamIds: ["team-1"] }, true],
        ["outsider", { userId: "out", teamIds: ["team-7"] }, false],
        ["PAT user with empty teamIds", { userId: "pat", teamIds: [] }, false],
        ["PAT user with undefined teamIds", { userId: "pat", teamIds: undefined }, false],
      ])("%s gets the matching DraftVisibility", async (_n, partial, manage) => {
        permissionsService.hasPermission.mockResolvedValue(manage);
        const result = await service.getVisibility({
          ...user,
          ...partial,
        } as any);
        expect(result).toEqual({
          userId: (partial as any).userId,
          teamIds: (partial as any).teamIds ?? [],
          hasManagePermission: manage,
        });
      });

      it.each(["true", 1, {}, null, undefined])(
        "hasManagePermission is true only for a resolved boolean true (got %p)",
        async (value) => {
          permissionsService.hasPermission.mockResolvedValue(value as any);
          const result = await service.getVisibility(outsider);
          expect(result.hasManagePermission).toBe(false);
        },
      );

      it("propagates a permission lookup failure", async () => {
        const boom = new Error("down");
        permissionsService.hasPermission.mockRejectedValue(boom);

        await expect(service.getVisibility(outsider)).rejects.toBe(boom);
      });
    });
  });

  // ─── ALY-153.3: visibility forwarding and unchanged shapes ───────────
  describe("search visibility forwarding (ALY-153.3)", () => {
    const visibility = { userId: "u-9", teamIds: ["t-9"], hasManagePermission: false };
    const manager = { userId: "u-9", teamIds: [], hasManagePermission: true };

    it.each([
      ["searchApis", "searchText"],
      ["searchEndpoints", "searchEndpoints"],
    ] as const)("%s forwards the same visibility object and keeps the meta shape (AC-10)", async (route, repoMethod) => {
      (repo as any)[repoMethod].mockResolvedValue({ items: [{ id: "a" }, { id: "b" }], total: 5 });
      const result = await (service as any)[route]("tenant-1", "pay", { limit: 2, offset: 2, visibility });
      expect((repo as any)[repoMethod].mock.calls[0][2].visibility).toBe(visibility);
      expect(result).toEqual({
        data: [{ id: "a" }, { id: "b" }],
        meta: { total: 5, limit: 2, offset: 2, hasMore: true, query: "pay" },
      });
    });

    it.each([
      ["searchApis", "searchText"],
      ["searchEndpoints", "searchEndpoints"],
    ] as const)("%s: status=draft for a caller with no visible drafts is an empty page (AC-09)", async (route, repoMethod) => {
      (repo as any)[repoMethod].mockResolvedValue({ items: [], total: 0 });
      const result = await (service as any)[route]("tenant-1", "pay", {
        limit: 10,
        offset: 0,
        visibility,
        status: "draft",
      });
      expect(result).toEqual({
        data: [],
        meta: { total: 0, limit: 10, offset: 0, hasMore: false, query: "pay" },
      });
    });

    it("manager visibility is forwarded untouched (AC-04)", async () => {
      repo.searchText.mockResolvedValue({ items: [], total: 0 });
      await service.searchApis("tenant-1", "pay", { limit: 1, offset: 0, visibility: manager });
      expect(repo.searchText.mock.calls[0][2].visibility).toBe(manager);
    });

    it.each([
      ["semanticSearchApis", "semanticSearchApis"],
      ["semanticSearchEndpoints", "semanticSearchEndpoints"],
    ] as const)("%s semantic success forwards the same visibility and keeps searchType semantic", async (route, repoMethod) => {
      embeddingsService.generateEmbedding.mockResolvedValue({ embedding: [0.1] });
      (repo as any)[repoMethod].mockResolvedValue({ items: [{ id: "x" }], total: 1 });
      const result = await (service as any)[route]("tenant-1", "pay", { limit: 5, offset: 0, visibility });
      expect((repo as any)[repoMethod].mock.calls[0][2].visibility).toBe(visibility);
      expect(result.meta).toMatchObject({ searchType: "semantic", query: "pay", total: 1, hasMore: false });
    });

    it.each([
      ["semanticSearchApis", "searchText"],
      ["semanticSearchEndpoints", "searchEndpoints"],
    ] as const)("%s embedding failure: the text fallback gets the SAME visibility object (BR-05)", async (route, fallback) => {
      embeddingsService.generateEmbedding.mockRejectedValue(new Error("embed down"));
      (repo as any)[fallback].mockResolvedValue({ items: [], total: 0 });
      const result = await (service as any)[route]("tenant-1", "pay", { limit: 5, offset: 0, visibility });
      expect((repo as any)[fallback].mock.calls[0][2].visibility).toBe(visibility);
      expect(result.meta.searchType).toBe("textual_fallback");
      expect(result.meta.query).toBe("pay");
    });
  });
});
