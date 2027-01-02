import {
  Controller,
  Post,
  Body,
  UseGuards,
  Request,
  Logger,
} from "@nestjs/common";
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { describeErrorSafely } from "../memories/domain/safe-error.js";
import { EMBEDDING_LABEL_MAX_LENGTH, isUsableEmbeddingLabel } from "../llm/ports/embedding.port.js";
import { AuthGuard } from "../../access/permissions/guards/auth.guard.js";
import { MemoryScopeGuard } from "../memories/memory-scope.guard.js";
import {
  EmbeddingsService,
  EmbeddingResult,
  EmbeddingCallOptions,
} from "./embeddings.service.js";
import {
  EmbeddingsRepository,
  EMBEDDING_DIMENSIONS,
  INDEX_MEMORIES_LIMIT,
  SimilarityResult,
  embeddedTextHash,
  buildMemoryEmbeddingText,
} from "./infrastructure/embeddings.repository.js";
import {
  GenerateEmbeddingDto,
  BatchGenerateEmbeddingDto,
  EmbeddingTaskType,
} from "./dto/generate-embedding.dto.js";
import {
  defaultThresholdForTables,
  resolveEmbeddingVersion,
} from "./embedding-thresholds.js";
import {
  SearchSimilarDto,
  SearchSimilarResponseDto,
  SearchableTable,
} from "./dto/search-similar.dto.js";

/**
 * ALY-37: attributes the provider call to the authenticated actor so
 * it lands in the tenant's limiter/quota bucket, not the shared untenanted one.
 * Ids only. A request without an authenticated actor stays untenanted.
 */
function actorOptions(req?: {
  user?: { tenantId?: string; userId?: string };
}): EmbeddingCallOptions | undefined {
  const tenantId = req?.user?.tenantId;
  const userId = req?.user?.userId;
  // ALY-223.5: embedding context requires a tenant; no tenant = no context.
  if (!tenantId) return undefined;
  return { context: { tenantId, userId } };
}

@ApiTags("embeddings")
@ApiBearerAuth()
@UseGuards(AuthGuard)
@Controller("embeddings")
export class EmbeddingsController {
  private readonly logger = new Logger(EmbeddingsController.name);

  constructor(
    private readonly embeddingsService: EmbeddingsService,
    private readonly embeddingsRepository: EmbeddingsRepository,
  ) {}

  // Spends the AI budget of the organization, so it needs the right to write memories.
  @UseGuards(MemoryScopeGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Post("generate")
  @ApiOperation({ summary: "Generate embedding for text" })
  @ApiResponse({ status: 200, description: "Embedding generated successfully" })
  async generateEmbedding(
    @Body() dto: GenerateEmbeddingDto,
    @Request() req?: any,
  ): Promise<EmbeddingResult> {
    return this.embeddingsService.generateEmbedding(
      dto.text,
      dto.taskType ?? EmbeddingTaskType.RETRIEVAL_DOCUMENT,
      actorOptions(req),
    );
  }

  @UseGuards(MemoryScopeGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("generate/batch")
  @ApiOperation({ summary: "Generate embeddings for multiple texts" })
  @ApiResponse({
    status: 200,
    description: "Embeddings generated successfully",
  })
  async batchGenerateEmbeddings(
    @Body() dto: BatchGenerateEmbeddingDto,
    @Request() req?: any,
  ): Promise<EmbeddingResult[]> {
    return this.embeddingsService.batchGenerateEmbeddings(
      dto.texts,
      dto.taskType ?? EmbeddingTaskType.RETRIEVAL_DOCUMENT,
      actorOptions(req),
    );
  }

  // Returns stored memory rows by default: read scope (ALY-36.16).
  @UseGuards(MemoryScopeGuard)
  @Post("search")
  @ApiOperation({ summary: "Search for similar content using semantic search, or text search while no query embedding is available" })
  @ApiResponse({
    status: 200,
    description: "Similar content found",
    type: [SearchSimilarResponseDto],
  })
  async searchSimilar(
    @Request() req: any,
    @Body() dto: SearchSimilarDto,
  ): Promise<SimilarityResult[]> {
    const { userId, tenantId } = req.user;
    // The caller's own memberships (AuthGuard), never a client value (ALY-223.2).
    const authorizedTeamIds: readonly string[] = req.user.teamIds ?? [];

    const tables = dto.tables ?? [SearchableTable.MEMORIES];

    // Generate query embedding. Without one the search answers by text, like
    // the memory search (ALY-377 AC-10).
    let queryEmbedding: number[];
    try {
      queryEmbedding = await this.embeddingsService.generateQueryEmbedding(
        dto.query,
        { context: { tenantId, userId } },
      );
    } catch (error) {
      this.logger.warn(`Query embedding failed, text search used: ${describeErrorSafely(error)}`);
      return this.embeddingsRepository.searchSimilarByText(userId, tenantId, dto.query, tables, dto.limit ?? 10);
    }

    // Format embedding for PostgreSQL
    const embeddingVector =
      this.embeddingsService.formatEmbeddingForPg(queryEmbedding);

    // Search similar content. The query was embedded with the active version
    // (generateQueryEmbedding) and the repository reads that version's column.
    // A caller threshold wins; the default is the active version's (AC-07).
    const version = resolveEmbeddingVersion(this.embeddingsService.activeVersion);
    return this.embeddingsRepository.searchSimilar(
      userId,
      tenantId,
      embeddingVector,
      tables,
      dto.limit ?? 10,
      dto.threshold ?? defaultThresholdForTables(version, tables),
      // The same version the query vector was embedded with.
      version,
      authorizedTeamIds,
    );
  }

  // Scope-guarded after the class-level AuthGuard (ALY-36.16, AC-22/AC-34): write scope, see memory-route-scopes.ts.
  @UseGuards(MemoryScopeGuard)
  @Post("index/memories")
  @ApiOperation({ summary: "Index memories without embeddings" })
  @ApiResponse({ status: 200, description: "Memories indexed successfully" })
  async indexMemories(@Request() req: any): Promise<{ indexed: number }> {
    const { userId, tenantId } = req.user;
    let indexed = 0;

    // ALY-36.11 (AC-34): bounded per call; only the caller's own rows of this organization are read
    // and the vector write carries the caller as actor (user_id = actor) plus a
    // hash guard, so a row edited meanwhile is skipped, not overwritten.
    const memories =
      await this.embeddingsRepository.getMemoriesWithoutEmbedding(
        userId,
        tenantId,
        INDEX_MEMORIES_LIMIT,
      );

    for (const memory of memories) {
      try {
        const textToEmbed = buildMemoryEmbeddingText(memory.title, memory.content);
        // v1 and v2 in parallel (same dual embed as every other write); once
        // v2 is the active version the v2 leg is mandatory (AC-09) and a v2
        // failure skips this row like a v1 failure. D-04: the stored labels
        // are the ones the port returned.
        const v2Required = this.embeddingsService.activeVersion === "v2";
        const dual = await this.embeddingsService.embedDocumentDual(textToEmbed, {
          ...actorOptions(req),
          ...(v2Required ? { v2Required: true } : {}),
        });
        if (!isUsableEmbeddingLabel(dual.v1.model)) {
          // memories.embedding_model is VarChar(50): never store an unusable label.
          throw new Error("unusable embedding model label");
        }
        const v2 =
          dual.v2 &&
          isUsableEmbeddingLabel(dual.v2.model) &&
          dual.v2.embedding.length === EMBEDDING_DIMENSIONS
            ? dual.v2
            : null;
        if (v2Required && !v2) {
          this.embeddingsService.recordV2WriteFailure("UnusableResult");
          throw new Error("unusable v2 embedding result");
        }
        const expectedContentHash = embeddedTextHash(memory.title, memory.content);
        const written = await this.embeddingsRepository.updateMemoryEmbedding(
          userId,
          tenantId,
          memory.id,
          {
            embedding: dual.v1.embedding,
            model: dual.v1.model,
            expectedContentHash,
            onlyIfMissing: true,
          },
        );
        if (v2) {
          // Guarded like the v1 write (actor, hash, only while v2 is missing).
          // Before the flip a failure here only counts and never fails the row.
          try {
            await this.embeddingsRepository.updateMemoryEmbeddingV2(userId, tenantId, memory.id, {
              embedding: v2.embedding,
              model: v2.model,
              expectedContentHash,
              onlyIfMissing: true,
            });
          } catch (e) {
            if (v2Required) throw e;
            this.embeddingsService.recordV2WriteFailure("WriteFailed");
          }
        }
        if (written === 1) indexed++;
      } catch (error) {
        this.logger.error(
          `Failed to index memory ${memory.id}: ${describeErrorSafely(error)}`,
        );
      }
    }

    return { indexed };
  }
}
