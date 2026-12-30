import {
  Inject,
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  RequestTimeoutException,
  Logger,
} from "@nestjs/common";
import * as yaml from "yaml";
import { SafeFetchError, type SafeFetch } from "../../common/security/safe-fetch.js";
import {
  OpenApiFormatVersion,
  ApiLifecycleStatus,
  ClientModule,
  ModuleAction,
} from "@prisma/client";
import { describeErrorSafely } from "../memories/domain/safe-error.js";
import { apiError } from "../../common/http/api-error.js";
import { PermissionsService } from "../../access/permissions/permissions.service.js";
import {
  ApiCatalogRepository,
  ListOptions,
  ExtractedEndpoint,
  ExtractedServer,
} from "./infrastructure/api-catalog.repository.js";
import { EmbeddingsService } from "../embeddings/embeddings.service.js";
import { EmbeddingTaskType } from "../embeddings/dto/generate-embedding.dto.js";
import {
  resolveEmbeddingVersion,
  thresholdsFor,
} from "../embeddings/embedding-thresholds.js";
import { GeminiRateLimitError } from "../gemini-rate-limiter/gemini-rate-limiter.service.js";
import {
  DraftVisibility,
  canSeeDraft,
  normalizeTeamIds,
} from "./domain/draft-visibility.js";
import {
  ImportFileDto,
  ImportUrlDto,
  ImportMode,
  UpdateSpecificationDto,
} from "./dto/api-catalog.dto.js";

interface UserContext {
  userId: string;
  tenantId: string;
  teamId: string;
  teamIds: string[];
}

// GET /api-catalog options: teamFilter is the validated, lowercased team_id
type CatalogListOptions = ListOptions & { teamFilter?: string };

interface ValidationResult {
  valid: boolean;
  spec?: Record<string, unknown>;
  version?: "v2_0" | "v3_0" | "v3_1";
  errors?: Array<{ message: string; path?: string }>;
}

interface ExtractedMetadata {
  title: string;
  description?: string;
  version: string;
  tags: string[];
  servers: ExtractedServer[];
  endpoints: ExtractedEndpoint[];
}

/** Injection token for the outbound-fetch helper (ALY-96, D-07). */
export const API_CATALOG_SAFE_FETCH = Symbol("API_CATALOG_SAFE_FETCH");

/** One message for every failed URL fetch except a timeout (ALY-96 D-09). */
export const URL_FETCH_FAILED_MESSAGE = "Não foi possível acessar a URL";

@Injectable()
export class ApiCatalogService {
  constructor(
    private readonly repo: ApiCatalogRepository,
    @Inject(API_CATALOG_SAFE_FETCH) private readonly safeFetch: SafeFetch,
    private readonly embeddingsService: EmbeddingsService,
    private readonly permissionsService: PermissionsService,
  ) {}
  private readonly logger = new Logger(ApiCatalogService.name);

  /**
   * Draft visibility of the caller (any of the caller's teams, not only the
   * active one). Errors from the permission lookup propagate: the request
   * fails and the caller is never treated as a manager.
   */
  async getVisibility(user: UserContext): Promise<DraftVisibility> {
    const hasManagePermission = await this.permissionsService.hasPermission(
      user.userId,
      user.tenantId,
      ClientModule.api_catalog,
      ModuleAction.manage,
    );
    return {
      userId: user.userId,
      teamIds: normalizeTeamIds(user.teamIds),
      hasManagePermission: hasManagePermission === true,
    };
  }

  /**
   * Throws 404 (not 403) for a draft the caller cannot see, or of a deleted team
   * (ALY-361 BR-05). The team is read only for a draft outside the caller's teams,
   * the permission only when the creator/team shortcuts do not already apply.
   */
  private async assertDraftVisible(
    spec: {
      lifecycle_status: string;
      created_by: string | null | undefined;
      team_id: string | null | undefined;
    },
    user: UserContext,
    notFoundMessage = "Specification not found",
  ): Promise<void> {
    const base: DraftVisibility = {
      userId: user.userId,
      teamIds: normalizeTeamIds(user.teamIds),
      hasManagePermission: false,
    };
    if (spec.lifecycle_status !== "draft") return;
    if (!!spec.team_id && base.teamIds.includes(spec.team_id)) return;
    const visible = canSeeDraft(spec, base) || canSeeDraft(spec, await this.getVisibility(user));
    if (!visible || (!!spec.team_id && (await this.repo.isTeamDeleted(spec.team_id)))) {
      throw new NotFoundException(notFoundMessage);
    }
  }

  private isHiddenDraft(
    spec: Parameters<ApiCatalogService["assertDraftVisible"]>[0],
    user: UserContext,
  ): Promise<boolean> {
    return this.assertDraftVisible(spec, user).then(
      () => false,
      (error: unknown) => {
        if (error instanceof NotFoundException) return true;
        throw error;
      },
    );
  }

  /** 403 for an entry of a deleted team: it stays readable, and nobody changes it (ALY-361 D-03). */
  private async assertTeamNotDeleted(teamId: string, action: ModuleAction): Promise<void> {
    if (!(await this.repo.isTeamDeleted(teamId))) return;
    throw apiError(
      "FORBIDDEN_TEAM",
      "This API belongs to a deleted team and can no longer be changed. Import it as a new API in an open team.",
      { module: ClientModule.api_catalog, action, team_id: teamId },
    );
  }

  async list(user: UserContext, options: CatalogListOptions) {
    const { teamFilter, ...listOptions } = options;

    if (teamFilter) {
      // A team the caller is not in (or a random UUID) yields the same empty page
      const memberTeamId = (user.teamIds ?? []).find(
        (teamId) => teamId.toLowerCase() === teamFilter,
      );
      if (
        !memberTeamId ||
        (listOptions.teamId &&
          listOptions.teamId.toLowerCase() !== memberTeamId.toLowerCase())
      ) {
        return {
          data: [],
          meta: {
            total: 0,
            limit: listOptions.limit,
            offset: listOptions.offset,
            hasMore: false,
          },
        };
      }
      listOptions.teamId = memberTeamId;
    }

    // Check if user has manage permission (can see all drafts)
    const hasManagePermission = await this.permissionsService.hasPermission(
      user.userId,
      user.tenantId,
      ClientModule.api_catalog,
      ModuleAction.manage,
    );

    const { items, total } = await this.repo.list(user.tenantId, {
      ...listOptions,
      currentUserId: user.userId,
      // Drafts list: active team when resolved, else all the caller's teams
      currentUserTeamIds: user.teamId ? [user.teamId] : (user.teamIds ?? []),
      hasManagePermission,
    });

    return {
      data: items,
      meta: {
        total,
        limit: options.limit,
        offset: options.offset,
        hasMore: options.offset + items.length < total,
      },
    };
  }

  async searchApis(
    tenantId: string,
    query: string,
    options: {
      limit: number;
      offset: number;
      visibility: DraftVisibility;
      status?: ApiLifecycleStatus;
      tags?: string[];
    },
  ) {
    const { items, total } = await this.repo.searchText(
      tenantId,
      query,
      options,
    );

    return {
      data: items,
      meta: {
        total,
        limit: options.limit,
        offset: options.offset,
        hasMore: options.offset + items.length < total,
        query,
      },
    };
  }

  async searchEndpoints(
    tenantId: string,
    query: string,
    options: {
      limit: number;
      offset: number;
      visibility: DraftVisibility;
      specificationId?: string;
      method?: string;
    },
  ) {
    const { items, total } = await this.repo.searchEndpoints(
      tenantId,
      query,
      options,
    );

    return {
      data: items,
      meta: {
        total,
        limit: options.limit,
        offset: options.offset,
        hasMore: options.offset + items.length < total,
        query,
      },
    };
  }

  async semanticSearchApis(
    tenantId: string,
    query: string,
    options: {
      limit: number;
      offset: number;
      visibility: DraftVisibility;
      threshold?: number;
      status?: ApiLifecycleStatus;
      tags?: string[];
    },
    // ALY-37: the actor; absent = untenanted (older callers).
    userId?: string,
  ) {
    try {
      // AC-10 / D-04: the query is embedded with the version whose column the
      // repository reads (the active one). v1 keeps the exact legacy call.
      const embeddingResult = await this.embeddingsService.generateEmbedding(
        query,
        EmbeddingTaskType.RETRIEVAL_QUERY,
        this.embeddingsService.activeVersion === "v2"
          ? { context: { tenantId, userId }, version: "v2" }
          : { context: { tenantId, userId } },
      );

      const { items, total } = await this.repo.semanticSearchApis(
        tenantId,
        embeddingResult.embedding,
        options,
      );

      return {
        data: items,
        meta: {
          total,
          limit: options.limit,
          offset: options.offset,
          hasMore: options.offset + items.length < total,
          query,
          searchType: "semantic",
          threshold:
            options.threshold ??
            thresholdsFor(resolveEmbeddingVersion(this.embeddingsService.activeVersion))
              .apiCatalog,
        },
      };
    } catch (error) {
      this.logger.warn(
        `Semantic search (APIs) failed, falling back to textual search: ${describeErrorSafely(error)}`,
      );

      if (error instanceof GeminiRateLimitError) {
        this.logger.warn(
          `Semantic search (APIs) hit GeminiRateLimitError, retryAfterMs=${error.retryAfterMs ?? "unknown"}`,
        );
      }

      const textResult = await this.repo.searchText(tenantId, query, {
        limit: options.limit,
        offset: options.offset,
        visibility: options.visibility,
        status: options.status,
        tags: options.tags,
      });

      return {
        data: textResult.items,
        meta: {
          total: textResult.total,
          limit: options.limit,
          offset: options.offset,
          hasMore: options.offset + textResult.items.length < textResult.total,
          query,
          searchType: "textual_fallback",
        },
      };
    }
  }

  async semanticSearchEndpoints(
    tenantId: string,
    query: string,
    options: {
      limit: number;
      offset: number;
      visibility: DraftVisibility;
      threshold?: number;
      specificationId?: string;
      method?: string;
    },
    userId?: string,
  ) {
    try {
      // AC-10 / D-04: the query is embedded with the version whose column the
      // repository reads (the active one). v1 keeps the exact legacy call.
      const embeddingResult = await this.embeddingsService.generateEmbedding(
        query,
        EmbeddingTaskType.RETRIEVAL_QUERY,
        this.embeddingsService.activeVersion === "v2"
          ? { context: { tenantId, userId }, version: "v2" }
          : { context: { tenantId, userId } },
      );

      const { items, total } = await this.repo.semanticSearchEndpoints(
        tenantId,
        embeddingResult.embedding,
        options,
      );

      return {
        data: items,
        meta: {
          total,
          limit: options.limit,
          offset: options.offset,
          hasMore: options.offset + items.length < total,
          query,
          searchType: "semantic",
          threshold:
            options.threshold ??
            thresholdsFor(resolveEmbeddingVersion(this.embeddingsService.activeVersion))
              .apiCatalog,
        },
      };
    } catch (error) {
      this.logger.warn(
        `Semantic search (endpoints) failed, falling back to textual search: ${describeErrorSafely(error)}`,
      );

      if (error instanceof GeminiRateLimitError) {
        this.logger.warn(
          `Semantic search (endpoints) hit GeminiRateLimitError, retryAfterMs=${error.retryAfterMs ?? "unknown"}`,
        );
      }

      const textResult = await this.repo.searchEndpoints(tenantId, query, {
        limit: options.limit,
        offset: options.offset,
        visibility: options.visibility,
        specificationId: options.specificationId,
        method: options.method,
      });

      return {
        data: textResult.items,
        meta: {
          total: textResult.total,
          limit: options.limit,
          offset: options.offset,
          hasMore: options.offset + textResult.items.length < textResult.total,
          query,
          searchType: "textual_fallback",
        },
      };
    }
  }

  async get(idOrSlug: string, user: UserContext) {
    const spec = await this.repo.findByIdOrSlugWithDetails(
      user.tenantId,
      idOrSlug,
    );
    if (!spec) {
      throw new NotFoundException("Specification not found");
    }

    const isOwner = spec.created_by === user.userId;
    // Permission flags keep using the active team
    const isActiveTeam = !!user.teamId && spec.team_id === user.teamId;

    // Draft visibility check: 404 (not 403) to not reveal existence
    await this.assertDraftVisible(spec, user);

    const { deleted_at: teamDeletedAt, ...team } = spec.team ?? {};
    const isOpen = !teamDeletedAt; // nobody changes an entry of a deleted team

    return {
      ...spec,
      ...(spec.team && { team }),
      permissions: {
        canEdit: isOpen && (isOwner || isActiveTeam),
        canDelete: isOpen && isOwner,
        canPublish: isOpen && (isOwner || isActiveTeam),
        canManageVersions: isOpen && (isOwner || isActiveTeam),
      },
    };
  }

  async getOpenApiSpec(
    idOrSlug: string,
    user: UserContext,
    versionId?: string,
    format?: "json" | "yaml",
  ) {
    const spec = await this.repo.findByIdOrSlug(user.tenantId, idOrSlug);
    if (!spec) {
      throw new NotFoundException("Specification not found");
    }

    await this.assertDraftVisible(spec, user);

    const version = await this.repo.getOpenApiSpec(spec.id, versionId);
    if (!version) {
      throw new NotFoundException("Version not found");
    }

    const openapiSpec = version.openapi_spec as Record<string, unknown>;

    if (format === "yaml") {
      return {
        content: yaml.stringify(openapiSpec),
        contentType: "text/yaml",
        version: version.version,
        openapiVersion: version.openapi_version,
      };
    }

    return {
      content: openapiSpec,
      contentType: "application/json",
      version: version.version,
      openapiVersion: version.openapi_version,
    };
  }

  async importFromFile(content: string, dto: ImportFileDto, user: UserContext) {
    const validation = await this.validateSpec(content);

    if (!validation.valid) {
      throw new BadRequestException({
        message: "Especificação OpenAPI inválida",
        errors: validation.errors,
      });
    }

    return this.processImport(validation.spec!, validation.version!, dto, user);
  }

  async importFromUrl(dto: ImportUrlDto, user: UserContext) {
    const content = await this.fetchUrl(dto.url, dto.timeout ?? 30000);
    let validation: ValidationResult;
    try {
      validation = await this.validateSpec(content);
    } catch (error) {
      throw this.withoutBodyExcerpt(error);
    }

    if (!validation.valid) {
      throw new BadRequestException({
        message: "Especificação OpenAPI inválida",
        url: dto.url,
        errors: validation.errors,
      });
    }

    return this.processImport(validation.spec!, validation.version!, dto, user);
  }

  /**
   * Environment lookups only select a few spec columns, so the full spec is
   * loaded to apply the draft rule. A hidden draft answers 404.
   */
  private async assertEnvironmentSpecVisible(
    specificationId: string,
    user: UserContext,
  ): Promise<void> {
    const spec = await this.repo.findById(specificationId);
    if (!spec || spec.tenant_id !== user.tenantId) {
      throw new NotFoundException("Environment not found");
    }
    await this.assertDraftVisible(spec, user, "Environment not found");
  }

  async update(id: string, user: UserContext, dto: UpdateSpecificationDto) {
    const spec = await this.repo.findById(id);
    if (!spec) {
      throw new NotFoundException("Specification not found");
    }

    if (spec.tenant_id !== user.tenantId) {
      throw new NotFoundException("Specification not found");
    }

    await this.assertDraftVisible(spec, user);

    // Validate team ownership
    await this.permissionsService.assertTeamAccess(
      user.userId,
      user.tenantId,
      ClientModule.api_catalog,
      ModuleAction.update,
      spec.team_id,
      user.teamId,
    );

    if (dto.lifecycle_status) {
      this.validateLifecycleTransition(
        spec.lifecycle_status,
        dto.lifecycle_status as ApiLifecycleStatus,
      );
    }

    return this.repo.updateSpecification(id, {
      title: dto.title,
      description: dto.description,
      tags: dto.tags,
      lifecycle_status: dto.lifecycle_status as ApiLifecycleStatus,
    });
  }

  private validateLifecycleTransition(
    current: ApiLifecycleStatus,
    next: ApiLifecycleStatus,
  ): void {
    const allowedTransitions: Record<ApiLifecycleStatus, ApiLifecycleStatus[]> =
      {
        draft: ["published"],
        published: ["deprecated"],
        deprecated: ["published", "retired"],
        retired: [],
      };

    if (current === next) {
      return;
    }

    if (!allowedTransitions[current].includes(next)) {
      throw new BadRequestException({
        message: `Transição de status inválida: ${current} -> ${next}`,
        currentStatus: current,
        allowedTransitions: allowedTransitions[current],
      });
    }
  }

  async updateEndpoint(
    id: string,
    path: string,
    method: string,
    user: UserContext,
    dto: {
      summary?: string;
      description?: string;
      tags?: string[];
      deprecated?: boolean;
    },
  ) {
    const spec = await this.repo.findById(id);
    if (!spec || spec.deleted_at) {
      throw new NotFoundException("Specification not found");
    }

    if (spec.tenant_id !== user.tenantId) {
      throw new NotFoundException("Specification not found");
    }

    await this.assertDraftVisible(spec, user);

    // Validate team ownership
    await this.permissionsService.assertTeamAccess(
      user.userId,
      user.tenantId,
      ClientModule.api_catalog,
      ModuleAction.update,
      spec.team_id,
      user.teamId,
    );

    if (!spec.current_version_id) {
      throw new BadRequestException("API não possui versão ativa");
    }

    const result = await this.repo.updateEndpointInSpec(
      spec.current_version_id,
      path,
      method,
      dto,
    );

    if (!result) {
      throw new NotFoundException(
        `Endpoint ${method.toUpperCase()} ${path} não encontrado`,
      );
    }

    return result;
  }

  async delete(id: string, user: UserContext) {
    const spec = await this.repo.findById(id);
    if (!spec) {
      throw new NotFoundException("Specification not found");
    }

    if (spec.tenant_id !== user.tenantId) {
      throw new NotFoundException("Specification not found");
    }

    await this.assertDraftVisible(spec, user);

    // Validate team ownership
    await this.permissionsService.assertTeamAccess(
      user.userId,
      user.tenantId,
      ClientModule.api_catalog,
      ModuleAction.delete,
      spec.team_id,
      user.teamId,
    );

    return this.repo.delete(id);
  }

  async restore(id: string, user: UserContext) {
    const spec = await this.repo.findDeletedById(id);
    if (!spec) {
      throw new NotFoundException("API não encontrada ou não está deletada");
    }

    if (spec.tenant_id !== user.tenantId) {
      throw new NotFoundException("API não encontrada ou não está deletada");
    }

    await this.assertDraftVisible(
      spec,
      user,
      "API não encontrada ou não está deletada",
    );
    await this.assertTeamNotDeleted(spec.team_id, ModuleAction.update);

    const slugConflict = await this.repo.findBySlugExcludingId(
      user.tenantId,
      spec.slug,
      id,
    );
    if (slugConflict) {
      throw new ConflictException({
        message: `Slug "${spec.slug}" já está em uso por outra API`,
        // A draft the caller cannot see must not leak its id
        ...(!(await this.isHiddenDraft(slugConflict, user)) && { conflictingId: slugConflict.id }),
      });
    }

    return this.repo.restore(id);
  }

  async listEnvironments(specificationId: string, user: UserContext) {
    const spec = await this.repo.findById(specificationId);
    if (!spec || spec.deleted_at) {
      throw new NotFoundException("Specification not found");
    }

    if (spec.tenant_id !== user.tenantId) {
      throw new NotFoundException("Specification not found");
    }

    await this.assertDraftVisible(spec, user);

    return this.repo.listEnvironments(specificationId);
  }

  async createEnvironment(
    specificationId: string,
    user: UserContext,
    dto: {
      name: string;
      base_url: string;
      variables?: Record<string, unknown>;
    },
  ) {
    const spec = await this.repo.findById(specificationId);
    if (!spec || spec.deleted_at) {
      throw new NotFoundException("Specification not found");
    }

    if (spec.tenant_id !== user.tenantId) {
      throw new NotFoundException("Specification not found");
    }

    await this.assertDraftVisible(spec, user);

    // Validate team ownership
    await this.permissionsService.assertTeamAccess(
      user.userId,
      user.tenantId,
      ClientModule.api_catalog,
      ModuleAction.update,
      spec.team_id,
      user.teamId,
    );

    return this.repo.createEnvironment({
      specificationId,
      name: dto.name,
      baseUrl: dto.base_url,
      variables: dto.variables,
    });
  }

  async updateEnvironment(
    environmentId: string,
    user: UserContext,
    dto: {
      name?: string;
      base_url?: string;
      variables?: Record<string, unknown>;
    },
  ) {
    const env = await this.repo.findEnvironmentById(environmentId);
    if (!env || env.specification.deleted_at) {
      throw new NotFoundException("Environment not found");
    }

    if (env.specification.tenant_id !== user.tenantId) {
      throw new NotFoundException("Environment not found");
    }

    await this.assertEnvironmentSpecVisible(env.specification.id, user);

    // Validate team ownership
    await this.permissionsService.assertTeamAccess(
      user.userId,
      user.tenantId,
      ClientModule.api_catalog,
      ModuleAction.update,
      env.specification.team_id,
      user.teamId,
    );

    return this.repo.updateEnvironment(environmentId, {
      name: dto.name,
      baseUrl: dto.base_url,
      variables: dto.variables,
    });
  }

  async deleteEnvironment(environmentId: string, user: UserContext) {
    const env = await this.repo.findEnvironmentById(environmentId);
    if (!env || env.specification.deleted_at) {
      throw new NotFoundException("Environment not found");
    }

    if (env.specification.tenant_id !== user.tenantId) {
      throw new NotFoundException("Environment not found");
    }

    await this.assertEnvironmentSpecVisible(env.specification.id, user);

    // Validate team ownership
    await this.permissionsService.assertTeamAccess(
      user.userId,
      user.tenantId,
      ClientModule.api_catalog,
      ModuleAction.update,
      env.specification.team_id,
      user.teamId,
    );

    return this.repo.deleteEnvironment(environmentId);
  }

  async reorderEnvironments(
    specificationId: string,
    user: UserContext,
    environmentIds: string[],
  ) {
    const spec = await this.repo.findById(specificationId);
    if (!spec || spec.deleted_at) {
      throw new NotFoundException("Specification not found");
    }

    if (spec.tenant_id !== user.tenantId) {
      throw new NotFoundException("Specification not found");
    }

    await this.assertDraftVisible(spec, user);

    // Validate team ownership
    await this.permissionsService.assertTeamAccess(
      user.userId,
      user.tenantId,
      ClientModule.api_catalog,
      ModuleAction.update,
      spec.team_id,
      user.teamId,
    );

    await this.repo.reorderEnvironments(specificationId, environmentIds);
    return { success: true };
  }

  async listVersions(specificationId: string, user: UserContext) {
    const spec = await this.repo.findById(specificationId);
    if (!spec || spec.deleted_at) {
      throw new NotFoundException("Specification not found");
    }

    if (spec.tenant_id !== user.tenantId) {
      throw new NotFoundException("Specification not found");
    }

    await this.assertDraftVisible(spec, user);

    const versions = await this.repo.listVersions(specificationId);

    return versions.map((v) => ({
      id: v.id,
      version: v.version,
      openapiVersion: v.openapi_version,
      changelog: v.changelog,
      endpointsCount: v._count.endpoint_embeddings,
      isCurrent: v.id === spec.current_version_id,
      createdBy: v.creator,
      createdAt: v.created_at.toISOString(),
    }));
  }

  async createVersion(
    specificationId: string,
    content: string,
    user: UserContext,
    dto: { version?: string; changelog?: string; activate?: boolean },
  ) {
    const spec = await this.repo.findById(specificationId);
    if (!spec || spec.deleted_at) {
      throw new NotFoundException("Specification not found");
    }

    if (spec.tenant_id !== user.tenantId) {
      throw new NotFoundException("Specification not found");
    }

    await this.assertDraftVisible(spec, user);

    // Validate team ownership
    await this.permissionsService.assertTeamAccess(
      user.userId,
      user.tenantId,
      ClientModule.api_catalog,
      ModuleAction.update,
      spec.team_id,
      user.teamId,
    );

    const validation = await this.validateSpec(content);
    if (!validation.valid) {
      throw new BadRequestException({
        message: "Especificação OpenAPI inválida",
        errors: validation.errors,
      });
    }

    const metadata = this.extractMetadata(validation.spec!);
    const version =
      dto.version ||
      metadata.version ||
      (await this.generateNextVersion(specificationId));

    const existing = await this.repo.findVersionBySpecAndVersion(
      specificationId,
      version,
    );
    if (existing) {
      throw new ConflictException({
        message: `Versão "${version}" já existe`,
        existingVersionId: existing.id,
        suggestion: "Use uma versão diferente ou atualize a existente",
      });
    }

    const versionRecord = await this.repo.createVersion({
      specificationId,
      version,
      openapiSpec: validation.spec!,
      openapiVersion: validation.version! as OpenApiFormatVersion,
      changelog: dto.changelog,
      createdBy: user.userId,
    });

    if (dto.activate !== false) {
      await this.repo.updateCurrentVersion(specificationId, versionRecord.id);
    }

    await this.repo.createEndpointEmbeddings(
      versionRecord.id,
      metadata.endpoints,
      { tenantId: user.tenantId, userId: user.userId },
    );

    return {
      id: versionRecord.id,
      version: versionRecord.version,
      isCurrent: dto.activate !== false,
      endpointsCount: metadata.endpoints.length,
    };
  }

  async activateVersion(
    specificationId: string,
    versionId: string,
    user: UserContext,
  ) {
    const spec = await this.repo.findById(specificationId);
    if (!spec || spec.deleted_at) {
      throw new NotFoundException("Specification not found");
    }

    if (spec.tenant_id !== user.tenantId) {
      throw new NotFoundException("Specification not found");
    }

    await this.assertDraftVisible(spec, user);

    // Validate team ownership
    await this.permissionsService.assertTeamAccess(
      user.userId,
      user.tenantId,
      ClientModule.api_catalog,
      ModuleAction.update,
      spec.team_id,
      user.teamId,
    );

    const version = await this.repo.findVersionById(versionId);
    if (!version || version.specification.id !== specificationId) {
      throw new NotFoundException("Versão não encontrada");
    }

    await this.repo.updateCurrentVersion(specificationId, versionId);

    return {
      success: true,
      activatedVersion: version.version,
    };
  }

  private async generateNextVersion(specificationId: string): Promise<string> {
    const latest = await this.repo.getLatestVersion(specificationId);

    if (!latest) return "1.0.0";

    const parts = latest.version.split(".");
    const patch = parseInt(parts[2] || "0", 10) + 1;
    return `${parts[0]}.${parts[1]}.${patch}`;
  }

  private async validateSpec(content: string): Promise<ValidationResult> {
    const parsed = this.parseContent(content);
    const version = this.detectVersion(parsed);

    // Dynamic import that won't be transformed to require() by TypeScript
    const { validate } = await (Function(
      'return import("@scalar/openapi-parser")',
    )() as Promise<typeof import("@scalar/openapi-parser")>);
    const result = await validate(parsed as Record<string, unknown>);

    // Erros que podem ser ignorados (warnings comuns de specs geradas por frameworks)
    // Esses erros são frequentes em specs geradas por NestJS, Spring, FastAPI, etc.
    const ignorableErrors = [
      "Property name is not expected to be here",
      "Property in is not expected to be here",
      "Property examples is not expected to be here",
      "Property example is not expected to be here",
      "Property format is not expected to be here",
      "Property nullable is not expected to be here",
      "Property readOnly is not expected to be here",
      "Property writeOnly is not expected to be here",
      "Property deprecated is not expected to be here",
      "Property xml is not expected to be here",
      "Property externalDocs is not expected to be here",
      "Property discriminator is not expected to be here",
      "Property x-", // extensões customizadas (x-codegen, x-nullable, etc.)
      "must NOT have additional properties", // erros genéricos de propriedades extras
    ];

    if (!result.valid) {
      // Filtrar erros ignoráveis
      const criticalErrors = (result.errors || []).filter((err: unknown) => {
        const e = err as Record<string, unknown>;
        const message = String(e.message || "");
        return !ignorableErrors.some((ignorable) =>
          message.includes(ignorable),
        );
      });

      // Se ainda há erros críticos, retorna inválido
      if (criticalErrors.length > 0) {
        return {
          valid: false,
          errors: criticalErrors.map((err: unknown) => {
            const e = err as Record<string, unknown>;
            return {
              message: String(e.message || "Erro desconhecido"),
              path: Array.isArray(e.path) ? e.path.join(".") : undefined,
            };
          }),
        };
      }
      // Se só tinha erros ignoráveis, considera válido
    }

    return {
      valid: true,
      spec: parsed as Record<string, unknown>,
      version,
    };
  }

  private parseContent(content: string): unknown {
    const trimmed = content.trim();

    if (trimmed.startsWith("{")) {
      try {
        return JSON.parse(content);
      } catch (e) {
        throw new BadRequestException({
          message: "JSON inválido",
          details: (e as Error).message,
        });
      }
    }

    try {
      return yaml.parse(content);
    } catch (e) {
      throw new BadRequestException({
        message: "YAML inválido",
        details: (e as Error).message,
      });
    }
  }

  private detectVersion(spec: unknown): "v2_0" | "v3_0" | "v3_1" {
    const s = spec as Record<string, unknown>;

    if (s.swagger === "2.0") {
      return "v2_0";
    }

    if (typeof s.openapi === "string") {
      if (s.openapi.startsWith("3.1")) {
        return "v3_1";
      }
      if (s.openapi.startsWith("3.0")) {
        return "v3_0";
      }
    }

    throw new BadRequestException({
      message: "Versão do OpenAPI não suportada",
      details: "Suportamos OpenAPI 2.0 (Swagger), 3.0.x e 3.1.x",
    });
  }

  private extractMetadata(spec: Record<string, unknown>): ExtractedMetadata {
    const isV2 = "swagger" in spec;
    const info = (spec.info || {}) as Record<string, unknown>;

    return {
      title: String(info.title || "Untitled API"),
      description: info.description ? String(info.description) : undefined,
      version: String(info.version || "1.0.0"),
      tags: this.extractGlobalTags(spec),
      servers: this.extractServers(spec, isV2),
      endpoints: this.extractEndpoints(spec),
    };
  }

  private extractGlobalTags(spec: Record<string, unknown>): string[] {
    const tags = spec.tags as Array<{ name?: string }> | undefined;
    return (tags || []).map((tag) => String(tag.name || "")).filter(Boolean);
  }

  private extractServers(
    spec: Record<string, unknown>,
    isV2: boolean,
  ): ExtractedServer[] {
    if (isV2) {
      const schemes = (spec.schemes as string[]) || ["https"];
      const host = String(spec.host || "localhost");
      const basePath = String(spec.basePath || "");

      return schemes.map((scheme) => ({
        url: `${scheme}://${host}${basePath}`,
        description: `${scheme.toUpperCase()} Server`,
      }));
    }

    const servers = spec.servers as
      | Array<{
          url?: string;
          description?: string;
          variables?: Record<string, unknown>;
        }>
      | undefined;

    return (servers || []).map((server) => ({
      url: String(server.url || ""),
      description: server.description ? String(server.description) : undefined,
      variables: server.variables,
    }));
  }

  private extractEndpoints(spec: Record<string, unknown>): ExtractedEndpoint[] {
    const endpoints: ExtractedEndpoint[] = [];
    const paths = (spec.paths || {}) as Record<string, Record<string, unknown>>;
    const httpMethods = [
      "get",
      "post",
      "put",
      "patch",
      "delete",
      "options",
      "head",
    ];

    for (const [path, pathItem] of Object.entries(paths)) {
      if (!pathItem || typeof pathItem !== "object") continue;

      for (const method of httpMethods) {
        const operation = pathItem[method] as
          | Record<string, unknown>
          | undefined;
        if (!operation) continue;

        endpoints.push({
          path,
          method,
          operationId: operation.operationId
            ? String(operation.operationId)
            : undefined,
          summary: operation.summary ? String(operation.summary) : undefined,
          description: operation.description
            ? String(operation.description)
            : undefined,
          tags: (operation.tags as string[]) || [],
          deprecated: Boolean(operation.deprecated),
        });
      }
    }

    return endpoints;
  }

  private async processImport(
    spec: Record<string, unknown>,
    version: "v2_0" | "v3_0" | "v3_1",
    dto: ImportFileDto | ImportUrlDto,
    user: UserContext,
  ) {
    const metadata = this.extractMetadata(spec);
    const slug = dto.slug || this.generateSlug(metadata.title);

    // Default mode é CREATE se não especificado
    const mode = dto.mode || ImportMode.CREATE;

    if (mode === ImportMode.CREATE) {
      const existing = await this.repo.findBySlug(user.tenantId, slug);
      if (existing) {
        // A draft the caller cannot see must not leak its id
        if (await this.isHiddenDraft(existing, user)) {
          throw new ConflictException({
            message: `API com slug "${slug}" já existe`,
            suggestion: "Use um slug diferente",
          });
        }
        throw new ConflictException({
          message: `API com slug "${slug}" já existe`,
          existingId: existing.id,
          suggestion: "Use mode=new_version para criar nova versão",
        });
      }

      return this.createNewSpec(spec, metadata, slug, version, user);
    }

    if (dto.mode === ImportMode.NEW_VERSION && dto.existingSpecificationId) {
      return this.createNewVersion(
        spec,
        metadata,
        version,
        dto.existingSpecificationId,
        dto.changelog,
        user,
      );
    }

    throw new BadRequestException("Modo de import inválido");
  }

  private async createNewSpec(
    spec: Record<string, unknown>,
    metadata: ExtractedMetadata,
    slug: string,
    openapiVersion: "v2_0" | "v3_0" | "v3_1",
    user: UserContext,
  ) {
    const specification = await this.repo.createSpecification({
      tenantId: user.tenantId,
      teamId: user.teamId,
      slug,
      title: metadata.title,
      description: metadata.description,
      originalTitle: metadata.title,
      originalDescription: metadata.description,
      tags: metadata.tags,
      createdBy: user.userId,
    });

    const versionRecord = await this.repo.createVersion({
      specificationId: specification.id,
      version: metadata.version,
      openapiSpec: spec,
      openapiVersion: openapiVersion as OpenApiFormatVersion,
      createdBy: user.userId,
    });

    await this.repo.updateCurrentVersion(specification.id, versionRecord.id);
    await this.repo.createEnvironments(specification.id, metadata.servers);
    await this.repo.createEndpointEmbeddings(
      versionRecord.id,
      metadata.endpoints,
      { tenantId: user.tenantId, userId: user.userId },
    );

    return {
      id: specification.id,
      slug: specification.slug,
      title: specification.title,
      version: versionRecord.version,
      endpointsCount: metadata.endpoints.length,
    };
  }

  private async createNewVersion(
    spec: Record<string, unknown>,
    metadata: ExtractedMetadata,
    openapiVersion: "v2_0" | "v3_0" | "v3_1",
    specificationId: string,
    changelog: string | undefined,
    user: UserContext,
  ) {
    const existing = await this.repo.findById(specificationId);
    if (!existing || existing.tenant_id !== user.tenantId) {
      throw new NotFoundException("Specification not found");
    }

    await this.assertDraftVisible(existing, user);
    await this.assertTeamNotDeleted(existing.team_id, ModuleAction.update);

    const versionRecord = await this.repo.createVersion({
      specificationId,
      version: metadata.version,
      openapiSpec: spec,
      openapiVersion: openapiVersion as OpenApiFormatVersion,
      changelog,
      createdBy: user.userId,
    });

    await this.repo.updateCurrentVersion(specificationId, versionRecord.id);
    await this.repo.createEndpointEmbeddings(
      versionRecord.id,
      metadata.endpoints,
      { tenantId: user.tenantId, userId: user.userId },
    );

    return {
      id: specificationId,
      slug: existing.slug,
      title: existing.title,
      version: versionRecord.version,
      endpointsCount: metadata.endpoints.length,
    };
  }

  private generateSlug(title: string): string {
    return title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 255);
  }

  /**
   * Parser messages quote the fetched body; a URL import must not hand any of
   * it back to the caller. Only the fixed version hint keeps its details.
   */
  private withoutBodyExcerpt(error: unknown): unknown {
    if (!(error instanceof BadRequestException)) return error;
    const body = error.getResponse() as { message?: string; details?: string };
    if (typeof body !== "object" || body === null) return error;
    const keepDetails = body.message === "Versão do OpenAPI não suportada";
    return new BadRequestException({
      message: body.message,
      ...(keepDetails ? { details: body.details } : {}),
    });
  }

  private async fetchUrl(url: string, timeoutMs: number): Promise<string> {
    try {
      return await this.safeFetch(url, { timeoutMs });
    } catch (error) {
      if (error instanceof SafeFetchError) {
        this.logger.warn(
          `URL import refused (${error.kind})${error.host ? ` host=${error.host}` : ""}`,
        );
        if (error.kind === "timeout") {
          throw new RequestTimeoutException("Timeout ao buscar URL");
        }
      }
      throw new BadRequestException(URL_FETCH_FAILED_MESSAGE);
    }
  }
}
