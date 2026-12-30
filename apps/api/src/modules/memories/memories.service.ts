import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import { I18nService } from "nestjs-i18n";
import {
  EmbeddingsService,
  type EmbeddingCallOptions,
} from "../embeddings/embeddings.service.js";
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  buildMemoryEmbeddingText,
} from "../embeddings/infrastructure/embeddings.repository.js";
import { EmbeddingTaskType } from "../embeddings/dto/generate-embedding.dto.js";
import { RateLimitedHttpException } from "../llm/infrastructure/rate-limiter.js";
import { TenantEmbeddingCapHttpException } from "../llm/infrastructure/retrying-embedding.port.js";
import {
  EMBEDDING_LABEL_MAX_LENGTH,
  isUsableEmbeddingLabel,
} from "../llm/ports/embedding.port.js";
import { describeErrorSafely } from "./domain/safe-error.js";
import {
  MemoriesRepository,
  MemoryListOptions,
} from "./infrastructure/memories.repository.js";
import { MemoryVisibilityScope } from "./domain/memory-access.policy.js";
import { MemoryAccessQueueService } from "./memory-access-queue.service.js";
import { MemoryRelationsRepository } from "./infrastructure/memory-relations.repository.js";
import { UpdateMemoryDto } from "./dto/create-memory.dto.js";
import { MemoryStatsResponseDto } from "./dto/stats.dto.js";
import { PreferencesBriefingResponseDto } from "./dto/preferences.dto.js";
import { MEMORY_SCOPES, MEMORY_SECTORS } from "./sector-heuristics.js";

/** Stable machine code of the 503 returned when a vector cannot be produced (ALY-36 D-16). */
export const EMBEDDING_UNAVAILABLE_CODE = "EMBEDDING_UNAVAILABLE";

/**
 * The one 503 for "the embedding could not be generated or stored" (AC-15,
 * AC-16). The body carries the code and an i18n key only: never the upstream
 * message, body or `cause` (ALY-36.10).
 */
export function embeddingUnavailable(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    code: EMBEDDING_UNAVAILABLE_CODE,
    message: "memories.embedding_unavailable",
  });
}

/**
 * The 503 for a twin-check advisory-lock wait that timed out (ALY-37.7):
 * fail-loud, nothing written, never a duplicate. i18n key only in the body.
 */
export const SAVE_BUSY_CODE = "SAVE_BUSY";
export function saveBusy(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    code: SAVE_BUSY_CODE,
    message: "memories.save_busy",
  });
}

/** A document vector with the label of the model that produced it (D-04). */
export interface EmbeddedDocument {
  vector: number[];
  model: string;
  /**
   * ALY-38.9: the v2 vector and the label the v2 port returned, present only
   * when the dual embed produced a usable one. Absent = v1 only.
   */
  v2?: { vector: number[]; model: string } | null;
}

/**
 * Same contract and failure mapping as embedDocumentOrUnavailable, but also
 * returns the model label the embedding port returned for that vector
 * (EmbeddingResult.model), so the stored `embedding_model` is always the label
 * of the vector it sits next to, never an env value or a constant (ALY-37
 * D-04 provenance). The label must be a non-blank string that fits the column;
 * anything else fails closed as the 503 with nothing written. A facade that
 * only exposes generateDocumentEmbedding (older seam) yields the default
 * Gemini label, which is what that path always was.
 */
export async function embedDocumentWithModelOrUnavailable(
  embeddings: Pick<EmbeddingsService, "generateDocumentEmbedding"> &
    Partial<Pick<EmbeddingsService, "generateEmbedding">>,
  text: string,
  logger: Logger,
  opts?: EmbeddingCallOptions,
): Promise<EmbeddedDocument> {
  let result: EmbeddedDocument;
  try {
    if (typeof embeddings.generateEmbedding === "function") {
      const r =
        opts === undefined
          ? await embeddings.generateEmbedding(
              text,
              EmbeddingTaskType.RETRIEVAL_DOCUMENT,
            )
          : await embeddings.generateEmbedding(
              text,
              EmbeddingTaskType.RETRIEVAL_DOCUMENT,
              opts,
            );
      result = { vector: r.embedding, model: r.model };
    } else {
      result = {
        vector:
          opts === undefined
            ? await embeddings.generateDocumentEmbedding(text)
            : await embeddings.generateDocumentEmbedding(text, opts),
        model: EMBEDDING_MODEL,
      };
    }
  } catch (err) {
    if (err instanceof RateLimitedHttpException || err instanceof TenantEmbeddingCapHttpException) throw err;
    logger.warn(`embedding unavailable: ${describeErrorSafely(err)}`);
    throw embeddingUnavailable();
  }
  if (
    typeof result.model !== "string" ||
    result.model.trim() === "" ||
    result.model.length > EMBEDDING_LABEL_MAX_LENGTH
  ) {
    // Never the label itself: only the fact that it cannot be stored.
    logger.warn("embedding unavailable: the port returned an unusable model label");
    throw embeddingUnavailable();
  }
  return result;
}

/**
 * Dual document embedding for a memory write (ALY-38.9, AC-14): v1 and v2 run
 * in parallel inside the same bound through EmbeddingsService.embedDocumentDual
 * (the save budget is the larger of the two, not the sum). v1 keeps the exact
 * contract and failure mapping of embedDocumentWithModelOrUnavailable. v2 is
 * best effort before the flip (`v2Required` stays false): a missing, failed,
 * wrong-dimension or unusable-label v2 yields `v2: null` and only counts. A
 * facade without embedDocumentDual (older seam) gets exactly the v1 helper.
 */
export async function embedDocumentDualOrUnavailable(
  embeddings: Pick<EmbeddingsService, "generateDocumentEmbedding"> &
    Partial<
      Pick<
        EmbeddingsService,
        | "generateEmbedding"
        | "embedDocumentDual"
        | "recordV2WriteFailure"
        | "activeVersion"
      >
    >,
  text: string,
  logger: Logger,
  opts?: EmbeddingCallOptions,
): Promise<EmbeddedDocument> {
  if (typeof embeddings.embedDocumentDual !== "function") {
    if (embeddings.activeVersion === "v2") {
      // v2 is mandatory and this facade cannot produce it: fail like v1.
      logger.warn("embedding unavailable: the facade cannot produce the required v2 vector");
      throw embeddingUnavailable();
    }
    return embedDocumentWithModelOrUnavailable(embeddings, text, logger, opts);
  }
  const v2Required = embeddings.activeVersion === "v2";
  let dual: Awaited<ReturnType<EmbeddingsService["embedDocumentDual"]>>;
  try {
    // `version` is never forwarded: the dual call owns it per leg.
    const { version: _version, ...callOpts } = opts ?? {};
    // AC-09: once v2 is the active version the v2 write is mandatory: a v2
    // failure fails the save exactly like v1 (full bound, no sub-bound). Before
    // the flip the option is absent and v2 stays best effort.
    dual = await embeddings.embedDocumentDual(
      text,
      v2Required ? { ...callOpts, v2Required: true } : callOpts,
    );
  } catch (err) {
    if (err instanceof RateLimitedHttpException || err instanceof TenantEmbeddingCapHttpException) throw err;
    logger.warn(`embedding unavailable: ${describeErrorSafely(err)}`);
    throw embeddingUnavailable();
  }
  if (!isUsableEmbeddingLabel(dual.v1?.model)) {
    logger.warn("embedding unavailable: the port returned an unusable model label");
    throw embeddingUnavailable();
  }
  const out: EmbeddedDocument = {
    vector: dual.v1.embedding,
    model: dual.v1.model,
    v2: null,
  };
  if (dual.v2) {
    if (
      isUsableEmbeddingLabel(dual.v2.model) &&
      Array.isArray(dual.v2.embedding) &&
      dual.v2.embedding.length === EMBEDDING_DIMENSIONS
    ) {
      out.v2 = { vector: dual.v2.embedding, model: dual.v2.model };
    } else if (v2Required) {
      // Mandatory v2 that cannot be stored (label/dimension) fails the save
      // like a v2 failure: counted by class only, then the usual 503.
      if (typeof embeddings.recordV2WriteFailure === "function") {
        embeddings.recordV2WriteFailure("UnusableResult");
      }
      logger.warn("embedding unavailable: the v2 result is unusable");
      throw embeddingUnavailable();
    } else {
      // Counted by class only: never the label, the text or the vector. The
      // facade counts and logs; an older seam without it only logs.
      if (typeof embeddings.recordV2WriteFailure === "function") {
        embeddings.recordV2WriteFailure("UnusableResult");
      } else {
        logger.warn("embedding.v2.write_failed class=UnusableResult");
      }
    }
  }
  if (v2Required && !out.v2) {
    // Defensive: a facade that returned no v2 while it was required.
    if (typeof embeddings.recordV2WriteFailure === "function") {
      embeddings.recordV2WriteFailure("MissingResult");
    }
    logger.warn("embedding unavailable: the required v2 result is missing");
    throw embeddingUnavailable();
  }
  return out;
}

@Injectable()
export class MemoriesService {
  private readonly logger = new Logger(MemoriesService.name);

  constructor(
    private readonly repo: MemoriesRepository,
    private readonly relationsRepo: MemoryRelationsRepository,
    private readonly i18n: I18nService,
    private readonly embeddingsService: EmbeddingsService,
    // Optional only so specs outside this slice that build the service without it keep working.
    @Optional() private readonly accessQueue?: MemoryAccessQueueService,
  ) {}

  async list(userId: string, options: MemoryListOptions) {
    const rows = await this.repo.list(userId, options);
    // Additive (AC-37): the author flag lets clients label others' content.
    // A teammate's user_id is not revealed: only the caller's own
    // rows keep it, other rows carry just `owned: false`.
    const memories = rows.map((m) => {
      const owned = m.user_id === userId;
      if (owned) return { ...m, owned };
      const { user_id: _author, ...rest } = m;
      return { ...rest, owned };
    });
    if (!options.includeRelations || memories.length === 0) {
      return memories;
    }
    const ids = memories.map((m) => m.id);
    const neighbors = await this.relationsRepo.findNeighborsForMemories(ids, {
      userId,
      tenantId: options.tenantId,
      teamIds: options.teamIds ?? [],
    });
    const grouped = new Map<string, typeof neighbors>();
    for (const n of neighbors) {
      const bucket = grouped.get(n.hit_id) ?? [];
      bucket.push(n);
      grouped.set(n.hit_id, bucket);
    }
    return memories.map((m) => ({
      ...m,
      relations: (grouped.get(m.id) ?? []).map((n) => ({
        relationType: n.relation_type,
        direction: n.direction,
        peerId: n.peer_id,
        peerTitle: n.peer_title,
        strength: n.strength,
      })),
    }));
  }

  /** Pagination total over the same predicate and filters as list(). */
  count(userId: string, options: MemoryListOptions) {
    return this.repo.countList(userId, options);
  }

  /** Tag names by frequency for the caller's visible active memories (ALY-126 BR-06). */
  listTagNames(
    userId: string,
    visibleTeamIds: readonly string[],
    tenantId: string | null,
  ): Promise<string[]> {
    return this.repo.listTagNames(userId, visibleTeamIds, tenantId);
  }

  async getStats(
    userId: string,
    visibleTeamIds: readonly string[],
    tenantId: string | null,
  ): Promise<MemoryStatsResponseDto> {
    const raw = await this.repo.getStats(userId, visibleTeamIds, tenantId);
    const avgRelationsPerMemory =
      raw.active > 0 ? (raw.relationsTotal * 2) / raw.active : 0;
    // The payload always carries the full canonical taxonomy (7 sectors,
    // 2 scopes), zero-filled — sectors outside it (free-text column) are
    // dropped rather than surfaced.
    const bySector = MEMORY_SECTORS.map((sector) => {
      const row = raw.bySector.find((entry) => entry.sector === sector);
      return {
        sector,
        count: row?.count ?? 0,
        recentCount: row?.recentCount ?? 0,
      };
    });
    const byScope = MEMORY_SCOPES.map((scope) => {
      const row = raw.byScope.find((entry) => entry.scope === scope);
      return { scope, count: row?.count ?? 0 };
    });
    return {
      total: raw.total,
      active: raw.active,
      archived: raw.archived,
      relationsTotal: raw.relationsTotal,
      avgRelationsPerMemory: Number(avgRelationsPerMemory.toFixed(2)),
      orphans: raw.orphans,
      topConnected: raw.topConnected,
      bySector,
      byScope,
    };
  }

  /**
   * Authorization for every memory mutation (ALY-36 AC-02/AC-03, D-14):
   *   author, in the credential's organization -> the row (ALY-331);
   *   visible, not own  -> 403 `memories.forbidden` (the body never names the author);
   *   anything else     -> 404 `memories.not_found`, the same body for a
   *                        nonexistent id and an invisible one.
   * Callers run this BEFORE any write.
   */
  async requireOwned(
    scope: MemoryVisibilityScope,
    id: string,
    opts?: { withContent?: boolean },
  ) {
    const owned = opts
      ? await this.repo.getOwned(scope.userId, scope.tenantId, id, opts)
      : await this.repo.getOwned(scope.userId, scope.tenantId, id);
    if (owned) {
      return owned;
    }
    const visible = await this.repo.getVisible(scope, id, {
      includeInvalidated: true,
    });
    if (visible) {
      throw new ForbiddenException("memories.forbidden");
    }
    throw new NotFoundException("memories.not_found");
  }

  /**
   * Read path of GET /memories/:id (ALY-36 D-15): through the shared
   * visibility predicate, a visible invalidated row stays readable and
   * reports `invalidatedAt`. tenant_id is never returned. Mutations use
   * requireOwned() (author-only).
   */
  async getReadable(
    scope: MemoryVisibilityScope,
    id: string,
    returnContent: boolean = false,
  ) {
    const memory = await this.repo.getVisible(scope, id, {
      withContent: returnContent,
      includeInvalidated: true,
    });
    if (!memory) {
      throw new NotFoundException("memories.not_found");
    }
    // AC-27 / AC-21: only after the visibility check passed; any visible reader
    // (a teammate included) refreshes access_count and last_accessed through the
    // queue. Synchronous, never awaits the database, never fails the read.
    try {
      this.accessQueue?.record(
        { userId: scope.userId, tenantId: scope.tenantId ?? null, teamIds: scope.teamIds },
        [memory.id],
      );
    } catch (err) {
      this.logger.warn(`access record failed: ${describeErrorSafely(err)}`);
    }
    const { tenant_id: _tenant, invalidated_at, ...rest } = memory;
    const owned = memory.user_id === scope.userId;
    // user_id only for the caller's own rows.
    const { user_id: _author, ...withoutAuthor } = rest;
    return {
      ...(owned ? rest : withoutAuthor),
      invalidatedAt: invalidated_at,
      owned,
    };
  }

  async update(
    scope: MemoryVisibilityScope,
    id: string,
    dto: UpdateMemoryDto,
    ifMatch?: string,
  ) {
    const current = await this.requireOwned(
      scope,
      id,
      dto.title !== undefined || dto.content !== undefined
        ? { withContent: true }
        : undefined,
    );
    if (ifMatch && current.updated_at?.toISOString() !== ifMatch) {
      throw new ConflictException({
        error: "Conflict",
        message: "Remote memory is newer than If-Match value. Pull first.",
        current_updated_at: current.updated_at?.toISOString(),
      });
    }
    // Sector change re-derives ONLY pinned; scope/team_id stay untouched
    // (scope promotion is governed — Phase 4, TEMA-2023).
    const data =
      dto.sector !== undefined
        ? { ...dto, pinned: dto.sector === "preferences" }
        : dto;

    const currentContent = (current as { content?: string }).content ?? "";
    const titleChanged =
      dto.title !== undefined && dto.title !== (current.title ?? "");
    const contentChanged =
      dto.content !== undefined && dto.content !== currentContent;
    if (!titleChanged && !contentChanged) {
      return this.repo.update(scope.userId, scope.tenantId, id, data);
    }

    // AC-18: the text changed, so the vector is regenerated BEFORE the write
    // (503 and nothing written if that fails) and stored in the SAME statement
    // as the new text (updateWithEmbedding). That statement stores NULL instead
    // of a vector of the wrong text if the field the patch does not set was
    // edited between the read above and the write.
    const embedded = await embedDocumentDualOrUnavailable(
      this.embeddingsService,
      buildMemoryEmbeddingText(
        dto.title ?? current.title ?? null,
        dto.content ?? currentContent,
      ),
      this.logger,
      // ALY-37.7: attribution for the gateway limiter/quota (ids only). Without
      // a tenant the call keeps the s1 one-argument shape (shared bucket).
      scope.tenantId
        ? { context: { tenantId: scope.tenantId, userId: scope.userId } }
        : undefined,
    );
    return this.repo.updateWithEmbedding(
      scope.userId,
      scope.tenantId,
      id,
      data,
      // D-04: the label the port returned for THIS vector.
      {
        embedding: embedded.vector,
        model: embedded.model,
        ...(embedded.v2
          ? { v2: { embedding: embedded.v2.vector, model: embedded.v2.model } }
          : {}),
      },
      { title: current.title ?? null, content: currentContent },
    );
  }

  async delete(scope: MemoryVisibilityScope, id: string) {
    await this.requireOwned(scope, id);
    return this.repo.delete(scope.userId, scope.tenantId, id);
  }

  async updateAccessCount(scope: MemoryVisibilityScope, id: string) {
    await this.requireOwned(scope, id);
    return this.repo.updateAccessCount(scope.userId, scope.tenantId, id);
  }

  /**
   * Pinned preferences briefing (TEMA-2107): a small, deterministic read
   * of the caller's `preferences` sector — no embeddings, no semantic
   * search. Budget enforcement (item count + char count) lives in the
   * repository; this just maps rows to the response DTO shape.
   */
  async getPreferencesBriefing(
    userId: string,
    tenantId: string | null | undefined,
  ): Promise<PreferencesBriefingResponseDto> {
    // ALY-193 BR-07: only the request's resolved tenant; without one there
    // is nothing to scope by, so return empty without touching the database.
    if (!tenantId) {
      return { items: [] };
    }
    const rows = await this.repo.findPinnedPreferences(userId, tenantId);
    return {
      items: rows.map((row) => ({
        id: row.id,
        title: row.title,
        content: row.content,
        tags: row.tags,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
    };
  }
}
