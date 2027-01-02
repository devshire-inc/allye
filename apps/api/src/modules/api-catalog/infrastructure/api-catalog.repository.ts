import { NotFoundException } from '@nestjs/common';
import { Injectable, Logger } from "@nestjs/common";
import {
  Prisma,
  ApiLifecycleStatus,
  OpenApiFormatVersion,
} from "@prisma/client";
import { DraftVisibility } from "../domain/draft-visibility.js";
import { draftVisibilitySql } from "./draft-visibility.sql.js";
import { PrismaService } from "../../../database/prisma.service.js";
import { isTeamDeleted } from "../../../access/identity/open-team.js";
import {
  EmbeddingsService,
  isAiBudgetRefusal,
  type EmbeddingCallOptions,
} from "../../embeddings/embeddings.service.js";
import {
  V2NullRowsMonitor,
  vectorColumnSql,
} from "../../embeddings/infrastructure/embeddings.repository.js";
import {
  resolveEmbeddingVersion,
  thresholdsFor,
} from "../../embeddings/embedding-thresholds.js";
import { EmbeddingTaskType } from "../../embeddings/dto/generate-embedding.dto.js";
import { isUsableEmbeddingLabel } from "../../llm/ports/embedding.port.js";
import {
  EMBEDDING_DIMENSIONS,
  vectorLiteral,
} from "../../embeddings/infrastructure/embeddings.repository.js";

export interface ExtractedEndpoint {
  path: string;
  method: string;
  operationId?: string;
  summary?: string;
  description?: string;
  tags: string[];
  deprecated: boolean;
}

/**
 * The text an endpoint is embedded from (ALY-38.10). Pure and deterministic;
 * shared by the writer and the v2 backfill. The format must not change: a
 * change would silently re-define what every stored vector means.
 */
export function buildApiEndpointEmbeddingText(endpoint: ExtractedEndpoint): string {
  const parts = [
    `${endpoint.method.toUpperCase()} ${endpoint.path}`,
    endpoint.summary,
    endpoint.description,
    endpoint.tags.length > 0 ? `Tags: ${endpoint.tags.join(", ")}` : null,
    endpoint.operationId ? `Operation: ${endpoint.operationId}` : null,
  ];

  return parts.filter(Boolean).join("\n");
}

/** An endpoint row without an embedding, with the fields of its text. */
export interface PendingEndpoint extends ExtractedEndpoint {
  id: string;
}

interface PendingEndpointRow {
  id: string;
  path: string;
  method: string;
  summary: string | null;
  description: string | null;
  operation_id: string | null;
  tags: string[] | null;
}

type EndpointVector = { embedding: number[]; model: string };

/**
 * Endpoints `e` (specification `s`) the daily job embeds: no vector, in an entry and a team that still exist, older
 * than an hour (a running import embeds its own rows) and not tried in the last 12 hours.
 */
const PENDING_EMBEDDING = Prisma.sql`
  FROM api_endpoint_embeddings e
  JOIN api_versions v ON v.id = e.version_id
  JOIN api_specifications s ON s.id = v.specification_id AND s.deleted_at IS NULL
  JOIN teams tm ON tm.id = s.team_id AND tm.deleted_at IS NULL
 WHERE e.embedding IS NULL
   AND e.created_at < (clock_timestamp() AT TIME ZONE 'UTC') - INTERVAL '1 hour'
   AND (e.embedded_at IS NULL OR e.embedded_at < (clock_timestamp() AT TIME ZONE 'UTC') - INTERVAL '12 hours')`;

export interface ExtractedServer {
  url: string;
  description?: string;
  variables?: Record<string, unknown>;
}

export interface CreateSpecificationInput {
  tenantId: string;
  teamId: string;
  slug: string;
  title: string;
  description?: string;
  originalTitle: string;
  originalDescription?: string;
  tags: string[];
  createdBy: string;
}

export interface CreateVersionInput {
  specificationId: string;
  version: string;
  openapiSpec: Record<string, unknown>;
  openapiVersion: OpenApiFormatVersion;
  changelog?: string;
  createdBy: string;
}

export type SortField = "title" | "created_at" | "updated_at" | "slug";
export type SortOrder = "asc" | "desc";

export interface ListOptions {
  limit: number;
  offset: number;
  status?: ApiLifecycleStatus | ApiLifecycleStatus[];
  query?: string;
  tags?: string[];
  sortBy?: SortField;
  sortOrder?: SortOrder;
  teamId?: string;
  openapiVersion?: string[];
  createdAfter?: Date;
  createdBefore?: Date;
  createdBy?: string;
  hasEndpoints?: boolean;
  // Draft visibility filter
  currentUserId?: string;
  // Teams whose drafts are visible: the active team when resolved, else all the caller's teams
  currentUserTeamIds?: string[];
  hasManagePermission?: boolean;
}

@Injectable()
export class ApiCatalogRepository {
  private readonly nullRows: V2NullRowsMonitor;

  constructor(
    private readonly prisma: PrismaService,
    private readonly embeddingsService: EmbeddingsService,
  ) {
    this.nullRows = new V2NullRowsMonitor(
      this.prisma as unknown as ConstructorParameters<typeof V2NullRowsMonitor>[0],
      new Logger(ApiCatalogRepository.name),
    );
  }

  async isTeamDeleted(teamId: string): Promise<boolean> {
    return isTeamDeleted(this.prisma, teamId);
  }

  async findBySlug(tenantId: string, slug: string) {
    return this.prisma.apiSpecification.findFirst({
      where: {
        tenant_id: tenantId,
        slug,
        deleted_at: null,
      },
    });
  }

  async findByIdOrSlug(tenantId: string, idOrSlug: string) {
    const isUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        idOrSlug,
      );

    if (isUuid) {
      return this.prisma.apiSpecification.findFirst({
        where: {
          id: idOrSlug,
          tenant_id: tenantId,
          deleted_at: null,
        },
        include: {
          current_version: true,
          environments: {
            orderBy: { position: "asc" },
          },
        },
      });
    }

    return this.prisma.apiSpecification.findFirst({
      where: {
        slug: idOrSlug,
        tenant_id: tenantId,
        deleted_at: null,
      },
      include: {
        current_version: true,
        environments: {
          orderBy: { position: "asc" },
        },
      },
    });
  }

  async findByIdOrSlugWithDetails(tenantId: string, idOrSlug: string) {
    const isUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        idOrSlug,
      );

    return this.prisma.apiSpecification.findFirst({
      where: {
        ...(isUuid ? { id: idOrSlug } : { slug: idOrSlug }),
        tenant_id: tenantId,
        deleted_at: null,
      },
      include: {
        current_version: {
          include: {
            endpoint_embeddings: {
              select: {
                id: true,
                path: true,
                method: true,
                summary: true,
                operation_id: true,
                tags: true,
              },
            },
          },
        },
        environments: {
          orderBy: { position: "asc" },
        },
        team: {
          select: {
            id: true,
            name: true,
            // Only for the permission flags; the service never answers it (ALY-361 D-03).
            deleted_at: true,
          },
        },
        creator: {
          select: {
            id: true,
            name: true,
          },
        },
        _count: {
          select: {
            versions: true,
            environments: true,
          },
        },
      },
    });
  }

  async findById(id: string) {
    return this.prisma.apiSpecification.findUnique({
      where: { id },
      include: {
        current_version: true,
        environments: {
          orderBy: { position: "asc" },
        },
      },
    });
  }

  async findByIdWithDetails(id: string) {
    const spec = await this.prisma.apiSpecification.findUnique({
      where: { id },
      include: {
        current_version: {
          include: {
            endpoint_embeddings: {
              select: {
                id: true,
                path: true,
                method: true,
                summary: true,
                operation_id: true,
                tags: true,
              },
            },
          },
        },
        environments: {
          orderBy: { position: "asc" },
        },
        team: {
          select: {
            id: true,
            name: true,
          },
        },
        creator: {
          select: {
            id: true,
            name: true,
          },
        },
        _count: {
          select: {
            versions: true,
            environments: true,
          },
        },
      },
    });

    return spec;
  }

  async findVersionById(versionId: string) {
    return this.prisma.apiVersion.findUnique({
      where: { id: versionId },
      include: {
        specification: {
          select: {
            id: true,
            tenant_id: true,
            deleted_at: true,
          },
        },
      },
    });
  }

  async getOpenApiSpec(specificationId: string, versionId?: string) {
    if (versionId) {
      return this.prisma.apiVersion.findFirst({
        where: { id: versionId, specification_id: specificationId },
        select: {
          id: true,
          version: true,
          openapi_spec: true,
          openapi_version: true,
        },
      });
    }

    const spec = await this.prisma.apiSpecification.findUnique({
      where: { id: specificationId },
      select: {
        current_version: {
          select: {
            id: true,
            version: true,
            openapi_spec: true,
            openapi_version: true,
          },
        },
      },
    });

    return spec?.current_version;
  }

  async list(tenantId: string, options: ListOptions) {
    const where: Prisma.ApiSpecificationWhereInput = {
      tenant_id: tenantId,
      deleted_at: null,
      // A draft of a deleted team is closed for everyone, managers and its creator too (ALY-361 BR-05).
      NOT: { lifecycle_status: "draft", team: { deleted_at: { not: null } } },
    };

    if (options.status) {
      if (Array.isArray(options.status)) {
        where.lifecycle_status = { in: options.status };
      } else {
        where.lifecycle_status = options.status;
      }
    }

    if (options.query) {
      where.OR = [
        { title: { contains: options.query, mode: "insensitive" } },
        { description: { contains: options.query, mode: "insensitive" } },
        { slug: { contains: options.query, mode: "insensitive" } },
      ];
    }

    if (options.tags && options.tags.length > 0) {
      where.tags = { hasSome: options.tags };
    }

    if (options.teamId) {
      where.team_id = options.teamId;
    }

    if (options.openapiVersion && options.openapiVersion.length > 0) {
      where.current_version = {
        openapi_version: {
          in: options.openapiVersion as OpenApiFormatVersion[],
        },
      };
    }

    if (options.createdAfter || options.createdBefore) {
      where.created_at = {};
      if (options.createdAfter) {
        where.created_at.gte = options.createdAfter;
      }
      if (options.createdBefore) {
        where.created_at.lte = options.createdBefore;
      }
    }

    if (options.createdBy) {
      where.created_by = options.createdBy;
    }

    // Draft visibility filter: drafts only visible to team members, owner, or users with manage permission
    if (!options.hasManagePermission && options.currentUserId) {
      // Omitted when there are no team ids (an empty list must match no team drafts)
      const teamIds = options.currentUserTeamIds ?? [];
      const teamDraftBranch =
        teamIds.length > 0
          ? [{ lifecycle_status: "draft" as const, team_id: { in: teamIds } }]
          : [];
      where.OR = [
        // Non-draft APIs are visible to everyone
        { lifecycle_status: { not: "draft" } },
        // Draft APIs visible to team members
        ...teamDraftBranch,
        // Draft APIs visible to the creator
        {
          lifecycle_status: "draft" as const,
          created_by: options.currentUserId,
        },
      ];

      // If there was already an OR clause (from query search), we need to combine them with AND
      if (options.query) {
        const queryCondition = {
          OR: [
            {
              title: { contains: options.query, mode: "insensitive" as const },
            },
            {
              description: {
                contains: options.query,
                mode: "insensitive" as const,
              },
            },
            { slug: { contains: options.query, mode: "insensitive" as const } },
          ],
        };
        where.AND = [
          queryCondition,
          {
            OR: [
              { lifecycle_status: { not: "draft" } },
              ...teamDraftBranch,
              {
                lifecycle_status: "draft" as const,
                created_by: options.currentUserId,
              },
            ],
          },
        ];
        delete where.OR;
      }
    }

    const includeEndpointCount = options.hasEndpoints !== undefined;

    const [items, total] = await Promise.all([
      this.prisma.apiSpecification.findMany({
        where,
        include: {
          current_version: {
            select: {
              id: true,
              version: true,
              openapi_version: true,
              created_at: true,
              ...(includeEndpointCount && {
                _count: {
                  select: { endpoint_embeddings: true },
                },
              }),
            },
          },
          team: {
            select: {
              id: true,
              name: true,
            },
          },
          creator: {
            select: {
              id: true,
              name: true,
            },
          },
          _count: {
            select: {
              environments: true,
              versions: true,
            },
          },
        },
        orderBy: {
          [options.sortBy || "updated_at"]: options.sortOrder || "desc",
        },
        take: options.limit,
        skip: options.offset,
      }),
      this.prisma.apiSpecification.count({ where }),
    ]);

    if (options.hasEndpoints !== undefined) {
      const filtered = items.filter((item) => {
        const endpointCount =
          (item.current_version as any)?._count?.endpoint_embeddings ?? 0;
        return options.hasEndpoints ? endpointCount > 0 : endpointCount === 0;
      });
      return { items: filtered, total: filtered.length };
    }

    return { items, total };
  }

  async createSpecification(input: CreateSpecificationInput) {
    return this.prisma.apiSpecification.create({
      data: {
        tenant_id: input.tenantId,
        team_id: input.teamId,
        slug: input.slug,
        title: input.title,
        description: input.description,
        original_title: input.originalTitle,
        original_description: input.originalDescription,
        tags: input.tags,
        created_by: input.createdBy,
      },
    });
  }

  async createVersion(input: CreateVersionInput) {
    return this.prisma.apiVersion.create({
      data: {
        specification_id: input.specificationId,
        version: input.version,
        openapi_spec: input.openapiSpec as Prisma.InputJsonValue,
        openapi_version: input.openapiVersion,
        changelog: input.changelog,
        created_by: input.createdBy,
      },
    });
  }

  async updateCurrentVersion(specificationId: string, versionId: string) {
    return this.prisma.apiSpecification.update({
      where: { id: specificationId },
      data: { current_version_id: versionId },
    });
  }

  async createEnvironments(
    specificationId: string,
    servers: ExtractedServer[],
  ) {
    if (servers.length === 0) {
      await this.prisma.apiEnvironment.create({
        data: {
          specification_id: specificationId,
          name: "Default",
          base_url: "http://localhost:3000",
          position: 0,
        },
      });
      return;
    }

    const data = servers.map((server, index) => ({
      specification_id: specificationId,
      name: server.description || `Server ${index + 1}`,
      base_url: server.url,
      variables: (server.variables || {}) as Prisma.InputJsonValue,
      position: index,
    }));

    await this.prisma.apiEnvironment.createMany({ data });
  }

  async createEndpointEmbeddings(
    versionId: string,
    endpoints: ExtractedEndpoint[],
    // ALY-37: the importing actor; absent = untenanted.
    context?: { tenantId: string; userId: string },
  ) {
    if (endpoints.length === 0) return;

    // First, save all endpoints without embeddings (fast)
    await this.saveEndpointsWithoutEmbeddings(versionId, endpoints);

    // Then, generate embeddings in background (async, with retry)
    this.generateEmbeddingsInBackground(versionId, endpoints, context).catch(
      (error) => {
      // Log error but don't fail the import
      console.error(
        `[ApiCatalog] Background embedding generation failed for version ${versionId}:`,
        error.message,
      );
      },
    );
  }

  private async saveEndpointsWithoutEmbeddings(
    versionId: string,
    endpoints: ExtractedEndpoint[],
  ) {
    // Bulk insert endpoints without embeddings
    const data = endpoints.map((ep) => ({
      version_id: versionId,
      path: ep.path,
      method: ep.method,
      summary: ep.summary || null,
      description: ep.description || null,
      operation_id: ep.operationId || null,
      tags: ep.tags,
    }));

    await this.prisma.apiEndpointEmbedding.createMany({ data });
  }

  /**
   * Generates embeddings for endpoints in background with retry logic.
   *
   * Batch size and delays keep the calls below the request limit of the provider.
   */
  private async generateEmbeddingsInBackground(
    versionId: string,
    endpoints: ExtractedEndpoint[],
    context?: { tenantId: string; userId: string },
  ) {
    const maxRetries = 3;
    const batchSize = 50;
    // Nobody waits for it: over the daily AI budget it defers (ALY-377 BR-06).
    const opts = context ? { context: { ...context, background: true } } : undefined;

    // Get all endpoint IDs for this version
    const savedEndpoints = await this.prisma.apiEndpointEmbedding.findMany({
      where: { version_id: versionId },
      select: { id: true, path: true, method: true },
      orderBy: { created_at: "asc" },
    });

    // Process in batches
    for (let i = 0; i < endpoints.length; i += batchSize) {
      const batchEndpoints = endpoints.slice(i, i + batchSize);
      const batchSavedEndpoints = savedEndpoints.slice(i, i + batchSize);
      const batchNumber = Math.floor(i / batchSize) + 1;
      const totalBatches = Math.ceil(endpoints.length / batchSize);

      console.log(
        `[ApiCatalog] Processing embedding batch ${batchNumber}/${totalBatches} for version ${versionId}`,
      );

      let retries = 0;
      let success = false;

      // The v2 leg starts with the first v1 attempt and is kept across v1
      // retries (never re-billed). The service bounds it by the pre-flip
      // sub-bound, counts its failures and resolves null instead of
      // rejecting, so v2 can neither slow nor fail the v1 write (D-62).
      // AC-09 (ALY-38.5): this stays best effort even when v2 is the active
      // version. Ingestion is a background job with no request to fail; a row
      // left with NULL v2 is excluded from v2 search (AC-13, logged) and
      // repaired by the backfill, so a mandatory v2 here would only turn a
      // transient provider failure into a lost catalog import.
      let v2Leg: Promise<EndpointVector[] | null> | null = null;

      while (!success && retries < maxRetries) {
        try {
          const texts = batchEndpoints.map((ep) => this.buildEmbeddingText(ep));
          if (!v2Leg) {
            v2Leg = this.startV2Leg(texts, opts);
          }
          // v1 first: a v1 failure goes to the retry/429/failure path at once,
          // never waiting on v2 (whose leg keeps running under its own bound).
          const embeddings =
            await this.embeddingsService.batchGenerateEmbeddings(
              texts,
              EmbeddingTaskType.RETRIEVAL_DOCUMENT,
              opts,
            );
          // Already bounded and never rejecting (null = no v2).
          const v2Results = await v2Leg;

          await this.storeEndpointEmbeddings(
            batchSavedEndpoints.slice(0, batchEndpoints.length).map((row) => row.id),
            embeddings,
            v2Results,
          );

          success = true;
          console.log(
            `[ApiCatalog] Batch ${batchNumber}/${totalBatches} completed successfully`,
          );
        } catch (error: unknown) {
          if (isAiBudgetRefusal(error)) {
            // The remaining rows keep a NULL embedding; EndpointEmbeddingJob embeds them on the next day.
            console.log(
              `[ApiCatalog] Daily AI budget reached, embeddings of version ${versionId} deferred from batch ${batchNumber}/${totalBatches}`,
            );
            return;
          }
          retries++;
          const err = error as { status?: number; message?: string };

          if (err.status === 429) {
            // Rate limit - wait and retry
            const waitTime = Math.min(60000 * retries, 180000); // 1min, 2min, 3min
            console.log(
              `[ApiCatalog] Rate limited, waiting ${waitTime / 1000}s before retry ${retries}/${maxRetries}`,
            );
            await this.delay(waitTime);
          } else {
            console.error(
              `[ApiCatalog] Embedding batch ${batchNumber} failed (attempt ${retries}/${maxRetries}):`,
              err.message,
            );
            if (retries >= maxRetries) {
              throw error;
            }
            await this.delay(5000); // Wait 5s before retry for other errors
          }
        }
      }

      // Small delay between successful batches to avoid rate limits
      if (i + batchSize < endpoints.length) {
        await this.delay(2000);
      }
    }

    console.log(
      `[ApiCatalog] All embeddings generated for version ${versionId}`,
    );
  }

  /** Organizations with endpoints that wait for an embedding, in random order (none is always first). */
  async listTenantsWithPendingEmbeddings(): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ tenant_id: string }>>(Prisma.sql`
      SELECT p.tenant_id FROM (SELECT DISTINCT s.tenant_id ${PENDING_EMBEDDING}) p ORDER BY random()`);
    return rows.map((row) => row.tenant_id);
  }

  /**
   * Takes up to `limit` endpoints without an embedding, never tried ones first. Until the vector
   * arrives `embedded_at` holds the time of the attempt, so no other instance takes the same rows.
   */
  async claimPendingEmbeddings(tenantId: string, limit: number): Promise<PendingEndpoint[]> {
    const rows = await this.prisma.$queryRaw<PendingEndpointRow[]>(Prisma.sql`
      WITH picked AS MATERIALIZED (
        SELECT e.id ${PENDING_EMBEDDING} AND s.tenant_id = ${tenantId}
         ORDER BY e.embedded_at ASC NULLS FIRST, e.created_at ASC, e.id ASC
         LIMIT ${limit}::int
         FOR UPDATE OF e SKIP LOCKED
      )
      UPDATE api_endpoint_embeddings t
         SET embedded_at = (clock_timestamp() AT TIME ZONE 'UTC')
        FROM picked
       WHERE t.id = picked.id
      RETURNING t.id, t.path, t.method, t.summary, t.description, t.operation_id, t.tags`);
    return rows.map((row) => ({
      id: row.id,
      path: row.path,
      method: row.method,
      summary: row.summary ?? undefined,
      description: row.description ?? undefined,
      operationId: row.operation_id ?? undefined,
      tags: row.tags ?? [],
      deprecated: false,
    }));
  }

  /** Embeds and stores one claimed batch of an organization, as background work. Returns the rows stored. */
  async embedPendingEndpoints(tenantId: string, endpoints: PendingEndpoint[]): Promise<number> {
    const opts = { context: { tenantId, background: true } };
    const texts = endpoints.map((ep) => this.buildEmbeddingText(ep));
    const v2Leg = this.startV2Leg(texts, opts);
    const embeddings = await this.embeddingsService.batchGenerateEmbeddings(texts, EmbeddingTaskType.RETRIEVAL_DOCUMENT, opts);
    return this.storeEndpointEmbeddings(endpoints.map((ep) => ep.id), embeddings, await v2Leg);
  }

  /** The best effort v2 leg of a batch: bounded by the service, `null` on any failure, never rejects. */
  private startV2Leg(texts: string[], opts: EmbeddingCallOptions | undefined): Promise<EndpointVector[] | null> {
    return this.embeddingsService
      .batchGenerateEmbeddingsV2Preflip(texts, EmbeddingTaskType.RETRIEVAL_DOCUMENT, opts)
      .catch(() => {
        this.embeddingsService.recordV2WriteFailure("Error");
        return null;
      });
  }

  /** Writes the vectors of a batch, one statement per endpoint. Returns how many were stored. */
  private async storeEndpointEmbeddings(
    endpointIds: string[],
    embeddings: EndpointVector[],
    v2Results: EndpointVector[] | null,
  ): Promise<number> {
    let stored = 0;
    for (let j = 0; j < endpointIds.length; j++) {
      const endpointId = endpointIds[j];
      const embedding = embeddings[j];
      // D-04: store the label returned with the vector; an unusable
      // label is not indexed (the id is logged, never the content).
      if (!isUsableEmbeddingLabel(embedding.model)) {
        console.error(
          `[ApiCatalog] Endpoint ${endpointId} not indexed: unusable embedding model label`,
        );
        continue;
      }
      const embeddingStr = this.embeddingsService.formatEmbeddingForPg(
        embedding.embedding,
      );

      let v2: { vector: string; model: string } | null = null;
      if (v2Results) {
        const candidate = v2Results[j];
        try {
          if (!candidate || !isUsableEmbeddingLabel(candidate.model)) {
            throw new Error("unusable v2 result");
          }
          v2 = {
            vector: vectorLiteral(candidate.embedding, EMBEDDING_DIMENSIONS),
            model: candidate.model,
          };
        } catch {
          this.embeddingsService.recordV2WriteFailure("UnusableResult");
        }
      }

      // One bound-parameter statement: v1 and v2 land together; without a
      // usable v2 the v2 columns are NULLed (never left stale).
      if (v2) {
        await this.prisma.$executeRaw`
          UPDATE api_endpoint_embeddings
          SET embedding = ${embeddingStr}::vector,
              embedding_model = ${embedding.model},
              embedded_at = now(),
              embedding_v2 = ${v2.vector}::vector,
              embedding_model_v2 = ${v2.model},
              embedded_at_v2 = now()
          WHERE id = ${endpointId}
        `;
      } else {
        await this.prisma.$executeRaw`
          UPDATE api_endpoint_embeddings
          SET embedding = ${embeddingStr}::vector,
              embedding_model = ${embedding.model},
              embedded_at = now(),
              embedding_v2 = NULL,
              embedding_model_v2 = NULL,
              embedded_at_v2 = NULL
          WHERE id = ${endpointId}
        `;
      }
      stored++;
    }
    return stored;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async updateEndpointInSpec(
    versionId: string,
    path: string,
    method: string,
    updates: {
      summary?: string;
      description?: string;
      tags?: string[];
      deprecated?: boolean;
    },
  ) {
    const version = await this.prisma.apiVersion.findUnique({
      where: { id: versionId },
      select: { openapi_spec: true },
    });

    if (!version) return null;

    const spec = version.openapi_spec as Record<string, unknown>;
    const paths = spec.paths as
      | Record<string, Record<string, unknown>>
      | undefined;

    if (!paths || !paths[path] || !paths[path][method.toLowerCase()]) {
      return null;
    }

    const operation = paths[path][method.toLowerCase()] as Record<
      string,
      unknown
    >;

    if (updates.summary !== undefined) {
      operation.summary = updates.summary;
    }
    if (updates.description !== undefined) {
      operation.description = updates.description;
    }
    if (updates.tags !== undefined) {
      operation.tags = updates.tags;
    }
    if (updates.deprecated !== undefined) {
      operation.deprecated = updates.deprecated;
    }

    await this.prisma.apiVersion.update({
      where: { id: versionId },
      data: { openapi_spec: spec as Prisma.InputJsonValue },
    });

    // Keep the stored row in step with the spec. v1 keeps its old vector (it is
    // re-embedded later, unchanged policy); v2 must not outlive the text it was
    // computed from, so it is NULLed in the SAME statement (ALY-38.10, AC-03).
    const sets: Prisma.Sql[] = [];
    if (updates.summary !== undefined) {
      sets.push(Prisma.sql`summary = ${updates.summary}`);
    }
    if (updates.description !== undefined) {
      sets.push(Prisma.sql`description = ${updates.description}`);
    }
    if (updates.tags !== undefined) {
      sets.push(Prisma.sql`tags = ${updates.tags}::text[]`);
    }
    if (sets.length > 0) {
      await this.prisma.$executeRaw`
        UPDATE api_endpoint_embeddings
        SET ${Prisma.join(sets, ", ")},
            embedding_v2 = NULL,
            embedding_model_v2 = NULL,
            embedded_at_v2 = NULL
        WHERE version_id = ${versionId}
          AND path = ${path}
          AND method = ${method.toLowerCase()}
      `;
    }

    return { path, method, ...updates };
  }

  async delete(id: string) {
    const spec = await this.prisma.apiSpecification.findUnique({
      where: { id },
      select: { slug: true },
    });

    // Rename slug to free it up for reuse (soft delete keeps the record)
    const deletedSlug = spec ? `deleted-${Date.now()}-${spec.slug}` : undefined;

    return this.prisma.apiSpecification.update({
      where: { id },
      data: {
        deleted_at: new Date(),
        ...(deletedSlug && { slug: deletedSlug }),
      },
    });
  }

  async listEnvironments(specificationId: string) {
    return this.prisma.apiEnvironment.findMany({
      where: { specification_id: specificationId },
      orderBy: { position: "asc" },
    });
  }

  async findEnvironmentById(id: string) {
    return this.prisma.apiEnvironment.findUnique({
      where: { id },
      include: {
        specification: {
          select: {
            id: true,
            tenant_id: true,
            team_id: true,
            deleted_at: true,
          },
        },
      },
    });
  }

  async createEnvironment(data: {
    specificationId: string;
    name: string;
    baseUrl: string;
    variables?: Record<string, unknown>;
  }) {
    const maxPosition = await this.prisma.apiEnvironment.aggregate({
      where: { specification_id: data.specificationId },
      _max: { position: true },
    });

    return this.prisma.apiEnvironment.create({
      data: {
        specification_id: data.specificationId,
        name: data.name,
        base_url: data.baseUrl,
        variables: (data.variables || {}) as Prisma.InputJsonValue,
        position: (maxPosition._max.position ?? -1) + 1,
      },
    });
  }

  async updateEnvironment(
    id: string,
    data: {
      name?: string;
      baseUrl?: string;
      variables?: Record<string, unknown>;
    },
  ) {
    return this.prisma.apiEnvironment.update({
      where: { id },
      data: {
        name: data.name,
        base_url: data.baseUrl,
        variables: data.variables as Prisma.InputJsonValue,
      },
    });
  }

  async deleteEnvironment(id: string) {
    return this.prisma.apiEnvironment.delete({
      where: { id },
    });
  }

  /** Every id must be an environment of this API; otherwise nothing changes. */
  async reorderEnvironments(specificationId: string, environmentIds: string[]) {
    await this.prisma.$transaction(async (tx) => {
      const own = await tx.apiEnvironment.count({
        where: { id: { in: environmentIds }, specification_id: specificationId },
      });
      if (own !== new Set(environmentIds).size) throw new NotFoundException('Environment not found');
      for (const [index, id] of environmentIds.entries()) {
        await tx.apiEnvironment.updateMany({
          where: { id, specification_id: specificationId },
          data: { position: index },
        });
      }
    });
  }

  async listVersions(specificationId: string) {
    return this.prisma.apiVersion.findMany({
      where: { specification_id: specificationId },
      select: {
        id: true,
        version: true,
        openapi_version: true,
        changelog: true,
        created_at: true,
        created_by: true,
        creator: {
          select: {
            id: true,
            name: true,
          },
        },
        _count: {
          select: {
            endpoint_embeddings: true,
          },
        },
      },
      orderBy: { created_at: "desc" },
    });
  }

  async findVersionBySpecAndVersion(specificationId: string, version: string) {
    return this.prisma.apiVersion.findFirst({
      where: { specification_id: specificationId, version },
    });
  }

  async getLatestVersion(specificationId: string) {
    return this.prisma.apiVersion.findFirst({
      where: { specification_id: specificationId },
      orderBy: { created_at: "desc" },
      select: { version: true },
    });
  }

  async updateSpecification(
    id: string,
    data: {
      title?: string;
      description?: string;
      tags?: string[];
      lifecycle_status?: ApiLifecycleStatus;
    },
  ) {
    return this.prisma.apiSpecification.update({
      where: { id },
      data: {
        ...data,
        updated_at: new Date(),
      },
    });
  }

  async findDeletedById(id: string) {
    return this.prisma.apiSpecification.findFirst({
      where: {
        id,
        deleted_at: { not: null },
      },
    });
  }

  async findBySlugExcludingId(
    tenantId: string,
    slug: string,
    excludeId: string,
  ) {
    return this.prisma.apiSpecification.findFirst({
      where: {
        tenant_id: tenantId,
        slug,
        deleted_at: null,
        id: { not: excludeId },
      },
    });
  }

  async restore(id: string) {
    return this.prisma.apiSpecification.update({
      where: { id },
      data: { deleted_at: null },
    });
  }

  private buildEmbeddingText(endpoint: ExtractedEndpoint): string {
    return buildApiEndpointEmbeddingText(endpoint);
  }

  private escape(str: string): string {
    return str.replace(/'/g, "''");
  }

  async searchText(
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
    const sanitizedQuery = query
      .replace(/[^\w\s\-]/g, " ")
      .trim()
      .split(/\s+/)
      .filter((term) => term.length > 0)
      .map((term) => `${term}:*`)
      .join(" & ");

    if (!sanitizedQuery) {
      return { items: [], total: 0 };
    }

    const statusFilter = options.status
      ? Prisma.sql`AND s.lifecycle_status = ${options.status}::"ApiLifecycleStatus"`
      : Prisma.empty;

    const tagsFilter =
      options.tags && options.tags.length > 0
        ? Prisma.sql`AND s.tags && ARRAY[${Prisma.join(options.tags)}]::text[]`
        : Prisma.empty;

    const visibilityFilter = draftVisibilitySql(options.visibility);

    const items = await this.prisma.$queryRaw<
      Array<{
        id: string;
        slug: string;
        title: string;
        description: string | null;
        tags: string[];
        lifecycle_status: string;
        created_at: Date;
        updated_at: Date;
        current_version_id: string | null;
        version: string | null;
        openapi_version: string | null;
        team_id: string | null;
        team_name: string | null;
        rank: number;
      }>
    >`
      SELECT
        s.id,
        s.slug,
        s.title,
        s.description,
        s.tags,
        s.lifecycle_status,
        s.created_at,
        s.updated_at,
        s.current_version_id,
        v.version,
        v.openapi_version,
        t.id as team_id,
        t.name as team_name,
        ts_rank(
          setweight(to_tsvector('portuguese', COALESCE(s.title, '')), 'A') ||
          setweight(to_tsvector('portuguese', COALESCE(s.description, '')), 'B') ||
          setweight(to_tsvector('english', COALESCE(s.original_title, '')), 'A') ||
          setweight(to_tsvector('english', COALESCE(s.original_description, '')), 'B'),
          to_tsquery('portuguese', ${sanitizedQuery})
        ) as rank
      FROM api_specifications s
      LEFT JOIN api_versions v ON v.id = s.current_version_id
      LEFT JOIN teams t ON t.id = s.team_id
      WHERE s.tenant_id = ${tenantId}
        AND s.deleted_at IS NULL
        ${visibilityFilter}
        AND (
          to_tsvector('portuguese', COALESCE(s.title, '')) ||
          to_tsvector('portuguese', COALESCE(s.description, '')) ||
          to_tsvector('english', COALESCE(s.original_title, '')) ||
          to_tsvector('english', COALESCE(s.original_description, ''))
        ) @@ to_tsquery('portuguese', ${sanitizedQuery})
        ${statusFilter}
        ${tagsFilter}
      ORDER BY rank DESC, s.updated_at DESC
      LIMIT ${options.limit}
      OFFSET ${options.offset}
    `;

    const countResult = await this.prisma.$queryRaw<[{ count: bigint }]>`
      SELECT COUNT(*) as count
      FROM api_specifications s
      WHERE s.tenant_id = ${tenantId}
        AND s.deleted_at IS NULL
        ${visibilityFilter}
        AND (
          to_tsvector('portuguese', COALESCE(s.title, '')) ||
          to_tsvector('portuguese', COALESCE(s.description, '')) ||
          to_tsvector('english', COALESCE(s.original_title, '')) ||
          to_tsvector('english', COALESCE(s.original_description, ''))
        ) @@ to_tsquery('portuguese', ${sanitizedQuery})
        ${statusFilter}
        ${tagsFilter}
    `;

    return {
      items: items.map((item) => ({
        id: item.id,
        slug: item.slug,
        title: item.title,
        description: item.description,
        tags: item.tags,
        lifecycle_status: item.lifecycle_status,
        created_at: item.created_at,
        updated_at: item.updated_at,
        current_version: item.current_version_id
          ? {
              id: item.current_version_id,
              version: item.version,
              openapi_version: item.openapi_version,
            }
          : null,
        team: item.team_id ? { id: item.team_id, name: item.team_name } : null,
        relevance: item.rank,
      })),
      total: Number(countResult[0].count),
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
    const sanitizedQuery = query
      .replace(/[^\w\s\-\/]/g, " ")
      .trim()
      .split(/\s+/)
      .filter((term) => term.length > 0)
      .map((term) => `${term}:*`)
      .join(" & ");

    if (!sanitizedQuery) {
      return { items: [], total: 0 };
    }

    const specFilter = options.specificationId
      ? Prisma.sql`AND s.id = ${options.specificationId}`
      : Prisma.empty;

    const methodFilter = options.method
      ? Prisma.sql`AND e.method = ${options.method.toLowerCase()}`
      : Prisma.empty;

    const visibilityFilter = draftVisibilitySql(options.visibility);

    const items = await this.prisma.$queryRaw<
      Array<{
        id: string;
        path: string;
        method: string;
        summary: string | null;
        description: string | null;
        operation_id: string | null;
        tags: string[];
        specification_id: string;
        spec_slug: string;
        spec_title: string;
        spec_version: string | null;
        rank: number;
      }>
    >`
      SELECT
        e.id,
        e.path,
        e.method,
        e.summary,
        e.description,
        e.operation_id,
        e.tags,
        s.id as specification_id,
        s.slug as spec_slug,
        s.title as spec_title,
        v.version as spec_version,
        ts_rank(
          setweight(to_tsvector('english', COALESCE(e.path, '')), 'A') ||
          setweight(to_tsvector('english', COALESCE(e.summary, '')), 'A') ||
          setweight(to_tsvector('english', COALESCE(e.description, '')), 'B') ||
          setweight(to_tsvector('english', COALESCE(e.operation_id, '')), 'B'),
          to_tsquery('english', ${sanitizedQuery})
        ) as rank
      FROM api_endpoint_embeddings e
      JOIN api_versions v ON v.id = e.version_id
      JOIN api_specifications s ON s.id = v.specification_id AND s.current_version_id = v.id
      WHERE s.tenant_id = ${tenantId}
        AND s.deleted_at IS NULL
        ${visibilityFilter}
        AND (
          to_tsvector('english', COALESCE(e.path, '')) ||
          to_tsvector('english', COALESCE(e.summary, '')) ||
          to_tsvector('english', COALESCE(e.description, '')) ||
          to_tsvector('english', COALESCE(e.operation_id, ''))
        ) @@ to_tsquery('english', ${sanitizedQuery})
        ${specFilter}
        ${methodFilter}
      ORDER BY rank DESC
      LIMIT ${options.limit}
      OFFSET ${options.offset}
    `;

    const countResult = await this.prisma.$queryRaw<[{ count: bigint }]>`
      SELECT COUNT(*) as count
      FROM api_endpoint_embeddings e
      JOIN api_versions v ON v.id = e.version_id
      JOIN api_specifications s ON s.id = v.specification_id AND s.current_version_id = v.id
      WHERE s.tenant_id = ${tenantId}
        AND s.deleted_at IS NULL
        ${visibilityFilter}
        AND (
          to_tsvector('english', COALESCE(e.path, '')) ||
          to_tsvector('english', COALESCE(e.summary, '')) ||
          to_tsvector('english', COALESCE(e.description, '')) ||
          to_tsvector('english', COALESCE(e.operation_id, ''))
        ) @@ to_tsquery('english', ${sanitizedQuery})
        ${specFilter}
        ${methodFilter}
    `;

    return {
      items: items.map((item) => ({
        id: item.id,
        path: item.path,
        method: item.method,
        summary: item.summary,
        description: item.description,
        operationId: item.operation_id,
        tags: item.tags,
        specification: {
          id: item.specification_id,
          slug: item.spec_slug,
          title: item.spec_title,
          version: item.spec_version,
        },
        relevance: item.rank,
      })),
      total: Number(countResult[0].count),
    };
  }

  async semanticSearchApis(
    tenantId: string,
    embedding: number[],
    options: {
      limit: number;
      offset: number;
      visibility: DraftVisibility;
      threshold?: number;
      status?: ApiLifecycleStatus;
      tags?: string[];
    },
  ) {
    // AC-10 / D-04: ONE column and ONE model version; the caller embedded the
    // query with the same (active) version. Threshold per version (AC-07).
    const version = resolveEmbeddingVersion(this.embeddingsService.activeVersion);
    const col = vectorColumnSql(version, "e");
    const threshold = options.threshold ?? thresholdsFor(version).apiCatalog;
    const embeddingStr = `[${embedding.join(",")}]`;

    const statusFilter = options.status
      ? Prisma.sql`AND s.lifecycle_status = ${options.status}::"ApiLifecycleStatus"`
      : Prisma.empty;

    const tagsFilter =
      options.tags && options.tags.length > 0
        ? Prisma.sql`AND s.tags && ARRAY[${Prisma.join(options.tags)}]::text[]`
        : Prisma.empty;

    const visibilityFilter = draftVisibilitySql(options.visibility);

    const items = await this.prisma.$queryRaw<
      Array<{
        id: string;
        slug: string;
        title: string;
        description: string | null;
        tags: string[];
        lifecycle_status: string;
        created_at: Date;
        updated_at: Date;
        current_version_id: string | null;
        version: string | null;
        openapi_version: string | null;
        team_id: string | null;
        team_name: string | null;
        similarity: number;
        matched_endpoint_path: string | null;
        matched_endpoint_method: string | null;
        matched_endpoint_summary: string | null;
      }>
    >`
      WITH endpoint_matches AS (
        SELECT DISTINCT ON (s.id)
          s.id as spec_id,
          e.path as endpoint_path,
          e.method as endpoint_method,
          e.summary as endpoint_summary,
          1 - (${col} <=> ${embeddingStr}::vector) as similarity
        FROM api_endpoint_embeddings e
        JOIN api_versions v ON v.id = e.version_id
        JOIN api_specifications s ON s.id = v.specification_id AND s.current_version_id = v.id
        WHERE s.tenant_id = ${tenantId}
          AND s.deleted_at IS NULL
          ${visibilityFilter}
          AND ${col} IS NOT NULL
          AND 1 - (${col} <=> ${embeddingStr}::vector) >= ${threshold}
          ${statusFilter}
          ${tagsFilter}
        ORDER BY s.id, similarity DESC
      )
      SELECT
        s.id,
        s.slug,
        s.title,
        s.description,
        s.tags,
        s.lifecycle_status,
        s.created_at,
        s.updated_at,
        s.current_version_id,
        v.version,
        v.openapi_version,
        t.id as team_id,
        t.name as team_name,
        em.similarity,
        em.endpoint_path as matched_endpoint_path,
        em.endpoint_method as matched_endpoint_method,
        em.endpoint_summary as matched_endpoint_summary
      FROM endpoint_matches em
      JOIN api_specifications s ON s.id = em.spec_id
      LEFT JOIN api_versions v ON v.id = s.current_version_id
      LEFT JOIN teams t ON t.id = s.team_id
      ORDER BY em.similarity DESC
      LIMIT ${options.limit}
      OFFSET ${options.offset}
    `;

    const countResult = await this.prisma.$queryRaw<[{ count: bigint }]>`
      SELECT COUNT(DISTINCT s.id) as count
      FROM api_endpoint_embeddings e
      JOIN api_versions v ON v.id = e.version_id
      JOIN api_specifications s ON s.id = v.specification_id AND s.current_version_id = v.id
      WHERE s.tenant_id = ${tenantId}
        AND s.deleted_at IS NULL
        ${visibilityFilter}
        AND ${col} IS NOT NULL
        AND 1 - (${col} <=> ${embeddingStr}::vector) >= ${threshold}
        ${statusFilter}
        ${tagsFilter}
    `;
    if (version === "v2") this.nullRows.note("api_endpoint_embeddings");

    return {
      items: items.map((item) => ({
        id: item.id,
        slug: item.slug,
        title: item.title,
        description: item.description,
        tags: item.tags,
        lifecycle_status: item.lifecycle_status,
        created_at: item.created_at,
        updated_at: item.updated_at,
        current_version: item.current_version_id
          ? {
              id: item.current_version_id,
              version: item.version,
              openapi_version: item.openapi_version,
            }
          : null,
        team: item.team_id ? { id: item.team_id, name: item.team_name } : null,
        similarity: item.similarity,
        matchedEndpoint: item.matched_endpoint_path
          ? {
              path: item.matched_endpoint_path,
              method: item.matched_endpoint_method,
              summary: item.matched_endpoint_summary,
            }
          : null,
      })),
      total: Number(countResult[0].count),
    };
  }

  async semanticSearchEndpoints(
    tenantId: string,
    embedding: number[],
    options: {
      limit: number;
      offset: number;
      visibility: DraftVisibility;
      threshold?: number;
      specificationId?: string;
      method?: string;
    },
  ) {
    const version = resolveEmbeddingVersion(this.embeddingsService.activeVersion);
    const col = vectorColumnSql(version, "e");
    const threshold = options.threshold ?? thresholdsFor(version).apiCatalog;
    const embeddingStr = `[${embedding.join(",")}]`;

    const specFilter = options.specificationId
      ? Prisma.sql`AND s.id = ${options.specificationId}`
      : Prisma.empty;

    const methodFilter = options.method
      ? Prisma.sql`AND e.method = ${options.method.toLowerCase()}`
      : Prisma.empty;

    const visibilityFilter = draftVisibilitySql(options.visibility);

    const items = await this.prisma.$queryRaw<
      Array<{
        id: string;
        path: string;
        method: string;
        summary: string | null;
        description: string | null;
        operation_id: string | null;
        tags: string[];
        specification_id: string;
        spec_slug: string;
        spec_title: string;
        spec_version: string | null;
        similarity: number;
      }>
    >`
      SELECT
        e.id,
        e.path,
        e.method,
        e.summary,
        e.description,
        e.operation_id,
        e.tags,
        s.id as specification_id,
        s.slug as spec_slug,
        s.title as spec_title,
        v.version as spec_version,
        1 - (${col} <=> ${embeddingStr}::vector) as similarity
      FROM api_endpoint_embeddings e
      JOIN api_versions v ON v.id = e.version_id
      JOIN api_specifications s ON s.id = v.specification_id AND s.current_version_id = v.id
      WHERE s.tenant_id = ${tenantId}
        AND s.deleted_at IS NULL
        ${visibilityFilter}
        AND ${col} IS NOT NULL
        AND 1 - (${col} <=> ${embeddingStr}::vector) >= ${threshold}
        ${specFilter}
        ${methodFilter}
      ORDER BY similarity DESC
      LIMIT ${options.limit}
      OFFSET ${options.offset}
    `;

    const countResult = await this.prisma.$queryRaw<[{ count: bigint }]>`
      SELECT COUNT(*) as count
      FROM api_endpoint_embeddings e
      JOIN api_versions v ON v.id = e.version_id
      JOIN api_specifications s ON s.id = v.specification_id AND s.current_version_id = v.id
      WHERE s.tenant_id = ${tenantId}
        AND s.deleted_at IS NULL
        ${visibilityFilter}
        AND ${col} IS NOT NULL
        AND 1 - (${col} <=> ${embeddingStr}::vector) >= ${threshold}
        ${specFilter}
        ${methodFilter}
    `;
    if (version === "v2") this.nullRows.note("api_endpoint_embeddings");

    return {
      items: items.map((item) => ({
        id: item.id,
        path: item.path,
        method: item.method,
        summary: item.summary,
        description: item.description,
        operationId: item.operation_id,
        tags: item.tags,
        specification: {
          id: item.specification_id,
          slug: item.spec_slug,
          title: item.spec_title,
          version: item.spec_version,
        },
        similarity: item.similarity,
      })),
      total: Number(countResult[0].count),
    };
  }
}
