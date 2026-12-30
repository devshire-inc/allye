import {
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  Optional,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Prisma } from "@prisma/client";
import { PLAN_FEATURES } from "../../common/plan-limits/plan-limits.constants.js";
import { PlanLimitsService } from "../../common/plan-limits/plan-limits.service.js";
import { PrismaService } from "../../database/prisma.service.js";
import {
  LockedComputeOutcome,
  MemoriesRepository,
  MemoryScopedRow,
  PrecomputedVector,
} from "./infrastructure/memories.repository.js";
import {
  EMBEDDING_MODEL,
  buildMemoryEmbeddingText,
  embeddedTextHash,
} from "../embeddings/infrastructure/embeddings.repository.js";
import {
  embedDocumentDualOrUnavailable,
  embeddingUnavailable,
  saveBusy,
} from "./memories.service.js";
import { isLockTimeoutError } from "./infrastructure/memories.repository.js";
import {
  MemoryRelationsRepository,
  BatchNeighborRaw,
} from "./infrastructure/memory-relations.repository.js";
import { RelationClassifierService } from "./relation-classifier.service.js";
import {
  ConflictResolution,
  ConflictResolverService,
} from "./conflict-resolver.service.js";
import { mergeDatedUpdate } from "./conflict-merge.util.js";
import type { MergedRelation } from "./domain/merged-decision.schema.js";
import { Candidate, candidateRealLength } from "./domain/candidate.js";
import { normalizeMemoryText, normalizeTags } from "./domain/normalize.js";
import { describeErrorSafely } from "./domain/safe-error.js";
import {
  LOCK_TIMEOUT_MS,
  MEMORY_MAX_CANDIDATES,
  RELATION_CAP_PER_SAVE,
  SECTOR_CLASSIFICATION_TIMEOUT_MS,
} from "./domain/limits.js";
import {
  SaveDeadline,
  assertWorstCaseBelowMcp,
  parseMergedDecisionFlag,
  parseSaveDeadlineSettings,
  type SaveDeadlineSettings,
} from "./domain/save-deadline.js";
import { validateNoopTarget } from "./domain/merged-decision.schema.js";
import { MemorySaveResolutionReason } from "./domain/save-resolution-reasons.js";
import {
  SaveCostAggregator,
  SaveTelemetryCollector,
  buildTotals,
  errorClassOf,
  type LlmCallSample,
  type SaveErrorClass,
} from "./domain/save-resolution-telemetry.js";
import {
  RankedStreamItem,
  reciprocalRankFusion,
} from "./reciprocal-rank-fusion.util.js";
import { SectorClassifierService } from "./sector-classifier.service.js";
import { MemorySkillLinkService } from "./memory-skill-link.service.js";
import {
  EmbeddingsService,
  type EmbeddingCallOptions,
} from "../embeddings/embeddings.service.js";
import { RateLimitedHttpException } from "../llm/infrastructure/rate-limiter.js";
import { TenantEmbeddingCapHttpException } from "../llm/infrastructure/retrying-embedding.port.js";
import { DEFAULT_GATEWAY_LIMITS, LLM_CONFIG, type LlmConfig } from "../llm/llm.config.js";
import type { EmbeddingCallContext } from "../llm/ports/embedding.port.js";
import {
  EmbeddingsRepository,
  MemoryLightResult,
} from "../embeddings/infrastructure/embeddings.repository.js";
import {
  MemoryLinkDto,
  SaveMemoryDto,
  SaveMemoryResponseDto,
} from "./dto/save-memory.dto.js";
import {
  RelatedMemoryHitDto,
  SearchMemoryDto,
  SearchMemoryResultDto,
} from "./dto/search-memory.dto.js";
import {
  MemoryRequestContext,
  visibleTeamIds,
} from "./memory-request-context.js";
import {
  MemorySector,
  deriveScopeFromSector,
  resolveMemoryPlacement,
} from "./sector-heuristics.js";
import {
  buildSaveWarning,
  withWarnings,
  type SaveWarningCode,
} from "./domain/save-warnings.js";
import { RerankerService } from "./retrieval/reranker.service.js";
import {
  EMBEDDING_THRESHOLDS,
  resolveEmbeddingVersion,
  thresholdsFor,
  type EmbeddingThresholds,
} from "../embeddings/embedding-thresholds.js";
import { MemoryAccessQueueService } from "./memory-access-queue.service.js";

/** ALY-51.2: closed enum, one per supersede attempted by a save (telemetry). */
type SupersedeAttemptReason =
  | "applied"
  | "guard_shrink"
  | "target_not_owned"
  | "persist_failed";

type SimilarMemory = Candidate & {
  scope?: string;
  owned?: boolean;
  /** Team of a team-scope candidate (placement join, ALY-37.7); undefined when unknown. */
  teamId?: string | null;
};

/** AC-35: how many of the saver's own top candidates the no-LLM containment check reads. */
const CONTAINED_CHECK_MAX_CANDIDATES = 3;
/*
 * AC-19: at or above the smartMemory.noopIdentical similarity of the active
 * version the LLM-less fallback NOOPs only on identical normalized content
 * (read through activeThresholds, ALY-38.5, AC-07).
 */

/** Thresholds of the version search and decisions currently run on. */
function activeThresholds(embeddings: {
  activeVersion?: unknown;
}): EmbeddingThresholds {
  return thresholdsFor(resolveEmbeddingVersion(embeddings?.activeVersion));
}

/**
 * The resolver's decision as seen by save(): `source: "none"` marks the
 * saves that skipped the resolver entirely (no similar candidates).
 */
type SaveConflictResolution = Omit<
  ConflictResolution,
  "source" | "degradeReason"
> & {
  source: "llm" | "fallback" | "none";
  /** s1 schema reasons and the merged-decision reasons (ALY-37.6). */
  degradeReason?: MemorySaveResolutionReason;
};

/**
 * Outcome of an UPDATE decision (ALY-36.7): applied in place, a noop because
 * the saver's text is already there, or a degrade to the ADD flow.
 */
type AggregatedUpdateOutcome =
  | { kind: "applied"; response: SaveMemoryResponseDto }
  | { kind: "noop"; response: SaveMemoryResponseDto }
  | { kind: "degrade"; reason?: MemorySaveResolutionReason };

/**
 * Centralized limits for the graph-based smart memory flow. The three
 * threshold entries are the v1 values of EMBEDDING_THRESHOLDS (kept for tests
 * and tooling); the code in force reads the table by the active embedding
 * version (activeThresholds), never these constants (AC-07).
 */
export const SMART_MEMORY_CONFIG = {
  /** >= this similarity triggers auto-linking with LLM classification. */
  linkingThreshold: EMBEDDING_THRESHOLDS.v1["smartMemory.link"],
  /** Max relations created per save, caps graph density. */
  maxRelationsPerSave: 5,
  /** Top-N similar memories considered for linking (AC-23: at most 8). */
  maxSimilarResults: MEMORY_MAX_CANDIDATES,
  /** Primary similarity threshold for user-facing semantic search. */
  searchThreshold: EMBEDDING_THRESHOLDS.v1["smartMemory.search"],
  /** Fallback threshold when primary search returns no results. */
  searchFallbackThreshold: EMBEDDING_THRESHOLDS.v1["smartMemory.fallback"],
} as const;

/**
 * Per-save state of the ALY-37.7 deadline flow (AC-11, AC-14): the clock, the
 * ids-only call context, the embedding options, the early-exit controller of
 * the concurrent sector call and the steps the deadline skipped (one warning
 * code each, D-38).
 */
interface SaveRun {
  deadline: SaveDeadline;
  context: EmbeddingCallContext;
  embedOpts: EmbeddingCallOptions;
  sectorAbort: AbortController;
  sector: Promise<SectorOutcome> | null;
  skipped: { resolver: boolean; sector: boolean; relations: boolean };
  /** D-38: a degraded ADD writes no skill link (set by every merged-path/deadline degrade). */
  degradedAdd: boolean;
  /** ALY-37.8 (AC-18): per-step durations/usage/cost; ids, numbers and enums only. */
  telemetry: SaveTelemetryCollector;
  /** Start stamp of the concurrent sector step; null when it never started. */
  sectorStartedAt: number | null;
  /** Set where a failure of the save is classified (embedding, twin-lock). */
  failure: {
    errorClass: SaveErrorClass;
    reason: MemorySaveResolutionReason;
    /** The save was a replacement that rolled back (ALY-342 AC-22). */
    supersedeReasons?: SupersedeAttemptReason[];
  } | null;
  /** The resolution line was emitted (a failure line never doubles it). */
  logged: boolean;
  /** A write of this save committed (insert or in-place UPDATE); shown on a failed line. */
  persisted: boolean;
}

/** Result of the concurrent sector classification (never rejects). */
interface SectorOutcome {
  classification?: { sector: MemorySector; confidence?: number; source?: string };
  /** The deadline stopped the classifier (never ran, timed out, or answered after the abort). */
  skippedByDeadline: boolean;
  /**
   * The placement is trustworthy for the NOOP validation: a real
   * classification, not the tag heuristic and not a deadline skip.
   */
  placementKnown: boolean;
}

/** Inspecting a thrown value must never throw (a Proxy or a throwing getter). */
function safeIsLockTimeout(err: unknown): boolean {
  try {
    return isLockTimeoutError(err);
  } catch {
    return false;
  }
}

/** Author scope for the skill auto-link: every team of the saver (skill view rule). */
function autoLinkScope(ctx: MemoryRequestContext) {
  return {
    userId: ctx.userId,
    tenantId: ctx.tenantId ?? null,
    teamIds: ctx.teamIds,
  };
}

/** ALY-37.7 plumbing of the save deadline into the UPDATE apply (save mode only). */
export interface EmbedBudget {
  /** Bound (clamped to the deadline) and ids-only context of the embedding. */
  options: EmbeddingCallOptions;
  /** The clamp comes from the deadline, so a failure may degrade instead of 503. */
  deadlineDriven: boolean;
}

export interface ApplyUpdateOptions {
  /** Row-lock timeout, evaluated AFTER the embedding (the deadline moves). */
  lockTimeoutMs?: () => number;
  /**
   * Evaluated at each embedding (the deadline moves). `null` = no time left:
   * the UPDATE degrades to ADD / a repair is skipped (vector stays NULL for the
   * index route, D-21). Absent = s1 behaviour (relocation).
   */
  embedding?: () => EmbedBudget | null;
  /** ALY-37.8: called once the in-place UPDATE committed (telemetry `persisted`). */
  onCommitted?: () => void;
}

/** How a repair embeds (ALY-37.7): options, tolerance and the label of a precomputed vector. */
export interface RepairEmbed {
  options?: EmbeddingCallOptions;
  /** Deadline-driven bound: a failure leaves the row NULL instead of the 503. */
  tolerateFailure?: boolean;
  /** Label of a `precomputed` vector (D-04). */
  model?: string;
  /** v2 vector (+ label) embedded together with a `precomputed` v1 vector (ALY-38.9). */
  v2?: { vector: number[]; model: string } | null;
}

/** What an apply decision acts for: the saver's own text (a save, or a relocated source row). */
export interface ApplySubject {
  title: string;
  content: string;
  tags?: string[];
}

export interface ApplyPathDeps {
  prisma: PrismaService;
  memoriesRepo: MemoriesRepository;
  memoryRelationsRepo: MemoryRelationsRepository;
  embeddingsService: EmbeddingsService;
  embeddingsRepo: EmbeddingsRepository;
  /** Save only: relocation never auto-links skills (ALY-36.13). */
  skillLinkService?: MemorySkillLinkService;
  logger: Logger;
  /** Prefix of the log lines ("save()" or "relocation"). */
  label: string;
  /**
   * `save`: the vector of an UPDATE is embedded before the lock and a repair
   * failure is a 503. `relocation`: the UPDATE stores NULL and is repaired
   * after the commit; a failure is logged by class and never fails the item.
   */
  mode: "save" | "relocation";
}

/** Outcome of validating a NOOP decision against the candidates (AC-07, AC-19). */
export type NoopDecision =
  | { kind: "noop"; target: SimilarMemory; strictFallback: boolean }
  | { kind: "add"; reason?: MemorySaveResolutionReason };

/**
 * The apply seam shared by SmartMemoryService.save and RelocationService
 * (ALY-36.21, AC-29, BR-14): the server-side checks and writes that turn a
 * resolver decision (ADD / UPDATE / SUPERSEDE / NOOP) about ONE subject text
 * into effects, always as the actor. Kept as a plain class built from each
 * service's own dependencies (no new provider), so both run the very same
 * code: the NOOP ownership + identity rule (AC-07, AC-19), the contained
 * check (AC-35), the locked UPDATE merge with its post-commit repair
 * (AC-11..AC-16, AC-36) and the guarded SUPERSEDE with its allowlisted edge
 * (AC-07, D-13). What differs (insert vs in-place relocation of the source
 * row, vector failure policy, skill auto-link) is selected by `mode`.
 */
export class MemoryApplyPath {
  constructor(private readonly d: ApplyPathDeps) {}

  /**
   * Validates a resolver NOOP. AC-07: a NOOP silently drops the subject's
   * text, so it is only valid toward a memory the actor authored; toward a
   * teammate's memory it becomes an ADD (`target_not_owned`). AC-19: the
   * LLM-less fallback may NOOP at >= 0.97 only on identical normalized
   * content, compared on the FULL content of the owned row (the candidate view
   * is a 500-character snippet).
   */
  async decideNoop(
    userId: string,
    tenantId: string,
    resolution: SaveConflictResolution,
    similar: SimilarMemory[],
    subjectContent: string,
  ): Promise<NoopDecision> {
    const target = similar.find((m) => m.id === resolution.targetMemoryId);
    if (!target) {
      return { kind: "add" };
    }
    const strictFallback =
      resolution.source === "fallback" &&
      target.similarity >=
        activeThresholds(this.d.embeddingsService)["smartMemory.noopIdentical"];
    const needsFullContent =
      strictFallback && candidateRealLength(target) > target.content.length;
    const ownedTarget = needsFullContent
      ? await this.d.memoriesRepo.getOwned(userId, tenantId, target.id, {
          withContent: true,
        })
      : await this.d.memoriesRepo.getOwned(userId, tenantId, target.id);
    const fallbackIdentical =
      strictFallback && ownedTarget
        ? normalizeMemoryText(
            needsFullContent
              ? ((ownedTarget as { content?: string }).content ?? "")
              : target.content,
          ) === normalizeMemoryText(subjectContent)
        : true;
    if (!ownedTarget) {
      this.d.logger.warn(
        `${this.d.label}: NOOP target ${target.id} is not authored by the saver, degrading to ADD`,
      );
      return { kind: "add", reason: "target_not_owned" };
    }
    if (!fallbackIdentical) {
      this.d.logger.warn(
        `${this.d.label}: fallback NOOP toward ${target.id} needs identical content, degrading to ADD`,
      );
      return { kind: "add" };
    }
    return { kind: "noop", target, strictFallback };
  }

  /**
   * Applies an UPDATE decision as a non-destructive aggregation
   * (TEMA-2057/2059, ALY-36.7): the target's current FULL content is read
   * under the row lock (the 500-char candidate snippet is never trusted), and the server
   * appends the saver's OWN text in a dated section while keeping the
   * existing title. The LLM never authors stored text (D-11): its
   * mergedTitle/mergedContent are ignored. Order (AC-12): containment of the
   * normalized addendum -> NOOP; cap (10000 code points incl. header) ->
   * degrade to ADD (merged_over_cap); otherwise UPDATE. ALY-36.8: all of that
   * runs inside one row-locked transaction on the freshly locked row; a lock
   * timeout degrades to ADD with reason `lock_timeout`.
   */
  async applyAggregatedUpdate(
    ctx: MemoryRequestContext,
    dto: ApplySubject,
    resolution: SaveConflictResolution,
    targetSimilarity: number,
    applyOpts: ApplyUpdateOptions = {},
  ): Promise<AggregatedUpdateOutcome> {
    const targetId = resolution.targetMemoryId!;

    // ALY-36.11 (AC-15): no provider call may run inside the lock, so the merge
    // is computed from an UNLOCKED read of the target and embedded here. Inside
    // the lock the repository recomputes the merge from the locked row and
    // stores this vector only if the text hash is the same; if a concurrent
    // writer changed the base it stores NULL instead (never a stale vector) and
    // the final content is embedded and repaired right after the commit. A
    // provider failure here is a 503 with nothing written.
    let vector: PrecomputedVector | undefined;
    // Relocation (ALY-36.21) stores NULL and repairs after the commit instead
    // (no pre-lock embedding, so a provider outage never blocks a merge).
    const base =
      this.d.mode === "save"
        ? await this.d.memoriesRepo.getOwned(ctx.userId, ctx.tenantId, targetId, {
            withContent: true,
          })
        : null;
    if (base && !base.invalidated_at) {
      const baseContent = (base as { content?: string }).content ?? "";
      const candidate = mergeDatedUpdate(baseContent, dto.content);
      if (candidate.kind === "merged") {
        // AC-14 (B2): the merge embedding must fit before deadline - tolerance;
        // without room the UPDATE degrades to ADD (still after the twin check).
        const budget = applyOpts.embedding ? applyOpts.embedding() : undefined;
        if (budget === null) {
          this.d.logger.warn(
            `${this.d.label}: no time left to embed the UPDATE merge for ${targetId}, degrading to ADD`,
          );
          return { kind: "degrade", reason: "deadline_exceeded" };
        }
        try {
          const embedded = await embedDocumentDualOrUnavailable(
            this.d.embeddingsService,
            buildMemoryEmbeddingText(base.title, candidate.content),
            this.d.logger,
            budget?.options,
          );
          vector = {
            embedding: embedded.vector,
            // D-04: the label the port returned for this vector.
            model: embedded.model,
            textHash: embeddedTextHash(base.title, candidate.content),
            // ALY-38.9: v2 of the SAME text, stored only on a hash match.
            ...(embedded.v2
              ? { v2: { embedding: embedded.v2.vector, model: embedded.v2.model } }
              : {}),
          };
        } catch (err) {
          // A failure of a DEADLINE-clamped embedding degrades (nothing is
          // written yet); a 429 and a failure within the s1 bound stay as is.
          if (
            budget?.deadlineDriven &&
            !(err instanceof RateLimitedHttpException) &&
            !(err instanceof TenantEmbeddingCapHttpException)
          ) {
            this.d.logger.warn(
              `${this.d.label}: UPDATE merge embedding hit the deadline bound, degrading to ADD`,
            );
            return { kind: "degrade", reason: "deadline_exceeded" };
          }
          throw err;
        }
      }
    }

    // ONE transaction (ALY-36.8): the repository locks the target row
    // (SELECT ... FOR UPDATE), hands the freshly locked row to this pure
    // callback and writes with a guarded UPDATE. Containment / idempotency /
    // cap therefore run on the merged row a concurrent writer just committed.
    // No provider call (embedding, resolver, classifier) happens in here.
    const locked = await this.d.memoriesRepo.updateAggregatedLocked(
      ctx.userId,
      ctx.tenantId,
      targetId,
      (row): LockedComputeOutcome => {
        const merge = mergeDatedUpdate(row.content ?? "", dto.content);
        if (merge.kind === "contained") {
          return { kind: "skip", reason: "contained" };
        }
        if (merge.kind === "over_cap") {
          return { kind: "skip", reason: "over_cap" };
        }
        return {
          kind: "write",
          content: merge.content,
          tags: Array.from(new Set([...(row.tags ?? []), ...(dto.tags ?? [])])),
        };
      },
      {
        vector,
        // ALY-37.7: below the remaining save deadline, evaluated now (after the embedding).
        ...(applyOpts.lockTimeoutMs !== undefined
          ? { lockTimeoutMs: applyOpts.lockTimeoutMs() }
          : {}),
      },
    );

    if (locked.kind === "lock_timeout") {
      // AC-36: never retried; the caller ADDs after the twin check.
      this.d.logger.warn(
        `${this.d.label}: UPDATE target ${targetId} row lock timed out, degrading to ADD`,
      );
      return { kind: "degrade", reason: "lock_timeout" };
    }
    if (locked.kind === "not_found") {
      this.d.logger.warn(
        `${this.d.label}: UPDATE target ${targetId} not accessible, archived or invalidated, degrading to ADD`,
      );
      return { kind: "degrade", reason: "target_not_owned" };
    }
    const existing = locked.row;
    if (locked.kind === "skipped") {
      if (locked.reason === "contained") {
        this.d.logger.log(
          `${this.d.label}: noop — saver text already contained in ${targetId}`,
        );
        // D-21: a retry must not leave the saver's own row without a vector.
        await this.repairOwnTargetIfMissing(ctx.userId, ctx.tenantId, targetId);
        return {
          kind: "noop",
          response: {
            action: "noop",
            memoryId: targetId,
            title: existing.title ?? dto.title,
            similarity: targetSimilarity,
            reason: "Content already captured by an existing memory",
          },
        };
      }
      this.d.logger.warn(
        `${this.d.label}: merged content for ${targetId} would exceed the content cap, degrading to ADD`,
      );
      return { kind: "degrade", reason: "merged_over_cap" };
    }
    const updated = locked.updated;
    try {
      applyOpts.onCommitted?.();
    } catch {
      // Telemetry never affects the save.
    }
    const mergedContent = updated.content;
    const mergedTags = updated.tags;

    // The vector was stored with the content when its hash matched. Otherwise a
    // concurrent writer changed the base and the row holds NULL: embed the FINAL
    // content now (the lock is released) and repair conditionally (D-21).
    if (!updated.vectorWritten) {
      const budget = applyOpts.embedding ? applyOpts.embedding() : undefined;
      if (budget === null) {
        // No time left (AC-14): the row keeps a NULL vector and the index
        // route repairs it (D-21); the committed UPDATE is still returned.
        this.d.logger.warn(
          `${this.d.label}: no time left to repair the vector of ${targetId}, left for the index route`,
        );
      } else {
        await this.repairVector(
          ctx.userId,
          ctx.tenantId,
          targetId,
          updated.title,
          mergedContent,
          undefined,
          budget
            ? { options: budget.options, tolerateFailure: budget.deadlineDriven }
            : undefined,
        );
      }
    }

    // Relocation never auto-links skills (no skillLinkService on its path).
    const skillLinks = this.d.skillLinkService;
    if (skillLinks) {
      try {
        await skillLinks.autoLinkSkills(
          autoLinkScope(ctx),
          targetId,
          mergedTags,
        );
      } catch (err) {
        this.d.logger.warn(
          `autoLinkSkills failed for ${targetId}: ${describeErrorSafely(err)}`,
        );
      }
    }

    return {
      kind: "applied",
      response: {
        action: "updated",
        memoryId: targetId,
        title: updated.title ?? dto.title,
        tags: updated.tags ?? mergedTags,
        sector: existing.sector ?? undefined,
        scope: existing.scope ?? undefined,
        links: [],
        // AC-32/D-03: fixed string, never the model's free-text reason.
        reason: "Aggregated into an existing memory (non-destructive)",
        createdAt: existing.created_at?.toISOString(),
        updatedAt:
          updated.updated_at?.toISOString() ?? new Date().toISOString(),
      },
    };
  }

  /**
   * AC-35: the first of the saver's OWN top candidates (at most
   * CONTAINED_CHECK_MAX_CANDIDATES, active, from the candidates already
   * retrieved) whose FULL content already holds the new text, by the same rule
   * the UPDATE merge uses (mergeDatedUpdate: base text at word boundaries with
   * >= 3 words or >= 20 code points, or the last dated section's body). No LLM.
   *
   * The candidate view is a 500-char snippet; a dated section appended by an
   * UPDATE sits at the TAIL, so a truncated candidate is read in full through
   * the actor-guarded getOwned. A candidate whose snippet already is the whole
   * content needs no read, but its authorship is still confirmed with getOwned
   * before it can swallow the save (a noop drops the saver's text).
   */
  async findContainedOwnCandidate(
    userId: string,
    tenantId: string,
    dto: { content: string; tags?: string[] },
    candidates: SimilarMemory[],
  ): Promise<SimilarMemory | null> {
    const own = candidates
      .filter((c) => c.owned !== false)
      .slice(0, CONTAINED_CHECK_MAX_CANDIDATES);
    const newText = normalizeMemoryText(dto.content);
    const newTags = normalizeTags(dto.tags ?? []);
    for (const candidate of own) {
      const truncated = candidateRealLength(candidate) > candidate.content.length;
      let fullContent = candidate.content;
      let owned: {
        invalidated_at?: Date | null;
        tags?: string[] | null;
      } | null = null;
      if (truncated) {
        const row = await this.d.memoriesRepo.getOwned(userId, tenantId, candidate.id, {
          withContent: true,
        });
        if (!row || row.invalidated_at) continue;
        fullContent = (row as { content?: string }).content ?? "";
        owned = row;
      }
      // The text EQUALS the whole candidate. That is an exact
      // duplicate, and the twin probe (title, content hash, sorted tags; team
      // excluded) decides it, so "same text, other tags" stays new information.
      if (normalizeMemoryText(fullContent) === newText) continue;
      if (mergeDatedUpdate(fullContent, dto.content).kind !== "contained") {
        continue;
      }
      owned ??= await this.d.memoriesRepo.getOwned(userId, tenantId, candidate.id);
      if (!owned || owned.invalidated_at) continue;
      // An addendum-shaped contained text is only a retry when it
      // carries no tag the row lacks; otherwise the tags are new information.
      // Title and placement are deliberately not compared: an UPDATE keeps the
      // base title, and the classified team is not identity (AC-17).
      const rowTags = new Set(normalizeTags(owned.tags ?? []));
      if (!newTags.every((tag) => rowTags.has(tag))) continue;
      return candidate;
    }
    return null;
  }

  /**
   * A noop that points at the saver's OWN row must not leave that row without
   * a vector (D-21): when it has none, embed its exact stored text (the
   * lock, if any, is already released) and repair conditionally. A row the
   * saver did not author yields no state and is never touched.
   */
  async repairOwnTargetIfMissing(
    actorUserId: string,
    tenantId: string,
    targetId: string,
    embedBudget?: () => EmbedBudget | null,
  ): Promise<void> {
    // AC-14: no time left means no repair (the row keeps NULL, D-21); a
    // deadline-clamped bound tolerates a failure. Absent = s1 behaviour.
    const budget = embedBudget ? embedBudget() : undefined;
    if (budget === null) return;
    const state = await this.d.memoriesRepo.getOwnedEmbeddingState(
      actorUserId,
      tenantId,
      targetId,
    );
    if (state?.embedding_missing) {
      await this.repairVector(
        actorUserId,
        tenantId,
        targetId,
        state.title,
        state.content,
        undefined,
        budget
          ? { options: budget.options, tolerateFailure: budget.deadlineDriven }
          : undefined,
      );
    }
  }

  /**
   * Conditional repair of a row whose vector is missing (AC-16, D-21): the
   * ACTOR-guarded write (`user_id = actor`, so a row authored by someone else
   * is never repaired by a save) that only lands while `embedding IS NULL` and
   * the row still has the text that was embedded. 0 rows is fine (somebody
   * repaired it, or the text changed and that writer owns the new vector). Any
   * failure of the embedding or of the write is a 503 on a save; on a
   * relocation it is logged by error class only (the item stays merged).
   */
  async repairVector(
    actorUserId: string,
    tenantId: string,
    memoryId: string,
    title: string | null,
    content: string,
    precomputed?: number[],
    embed?: RepairEmbed,
  ): Promise<void> {
    try {
      const text = buildMemoryEmbeddingText(title, content);
      // D-04: the stored label is the one the port returned for the vector
      // (a precomputed vector brings its own label). ALY-38.9: the v2 vector
      // comes from the same parallel dual embed.
      const embedded: {
        vector: number[];
        model: string;
        v2?: { vector: number[]; model: string } | null;
      } = precomputed
        ? {
            vector: precomputed,
            model: embed?.model ?? EMBEDDING_MODEL,
            v2: embed?.v2,
          }
        : await embedDocumentDualOrUnavailable(
            this.d.embeddingsService,
            text,
            this.d.logger,
            embed?.options,
          );
      const expectedContentHash = embeddedTextHash(title, content);
      await this.d.embeddingsRepo.updateMemoryEmbedding(actorUserId, tenantId, memoryId, {
        embedding: embedded.vector,
        model: embedded.model,
        expectedContentHash,
        onlyIfMissing: true,
      });
      if (embedded.v2) {
        // v2 is best effort before the flip: only if still missing, hash
        // guarded and actor guarded; a failure never fails the repair.
        try {
          await this.d.embeddingsRepo.updateMemoryEmbeddingV2(
            actorUserId,
            tenantId,
            memoryId,
            {
              embedding: embedded.v2.vector,
              model: embedded.v2.model,
              expectedContentHash,
              onlyIfMissing: true,
            },
          );
        } catch (v2Err) {
          this.d.logger.warn(
            `v2 vector repair failed for ${memoryId}: ${describeErrorSafely(v2Err)}`,
          );
        }
      }
    } catch (err) {
      this.d.logger.warn(
        `vector repair failed for ${memoryId}: ${describeErrorSafely(err)}`,
      );
      // A save fails closed (AC-16, 503). A relocation batch must not fail an
      // item whose write already committed (D-21): the row keeps NULL, never a
      // stale vector, and the index route repairs it.
      if (this.d.mode === "save") {
        // A gateway overload is a 429 with Retry-After (AC-10), not the 503.
        if (err instanceof RateLimitedHttpException || err instanceof TenantEmbeddingCapHttpException) throw err;
        // A deadline-clamped bound (AC-14): the committed row keeps NULL.
        if (embed?.tolerateFailure) return;
        throw embeddingUnavailable();
      }
    }
  }

  /**
   * Applies a conflict-resolver SUPERSEDE decision (TEMA-2058, ALY-36.9).
   * ONE transaction: the invalidation is the actor-guarded write
   * (`user_id = actor` in the SQL, AC-07); only when it affects exactly one
   * row is the `supersedes` edge written. Otherwise the target is not the
   * saver's: it stays untouched and the intent maps to an allowlisted
   * `contradicts` edge (D-13), which the relation write accepts toward a
   * non-owned target. `link` is null when the repository wrote no edge.
   */
  async persistSupersede(
    actorUserId: string,
    tenantId: string,
    newMemoryId: string,
    target: SimilarMemory,
    strength: number,
    createdBy = "system:conflict-resolver",
  ): Promise<{ link: MemoryLinkDto | null; invalidated: boolean }> {
    return this.d.prisma.$transaction(async (tx) => {
      const affected = await this.d.memoriesRepo.invalidate(
        tx,
        actorUserId,
        tenantId,
        target.id,
        newMemoryId,
      );
      return linkSuperseded(this.d, tx, actorUserId, tenantId, newMemoryId, target, strength, affected === 1, createdBy);
    });
  }
}

/** The relation of a new memory toward the one it replaces (`invalidated`) or, when that is not the saver's, contradicts. */
async function linkSuperseded(
  deps: Pick<ApplyPathDeps, "memoryRelationsRepo" | "logger" | "label">,
  tx: Prisma.TransactionClient,
  actorUserId: string,
  tenantId: string,
  newMemoryId: string,
  target: SimilarMemory,
  strength: number,
  invalidated: boolean,
  createdBy = "system:conflict-resolver",
): Promise<{ link: MemoryLinkDto | null; invalidated: boolean }> {
  const relationType = invalidated ? "supersedes" : "contradicts";
  const written = await deps.memoryRelationsRepo.createMany(
    actorUserId,
    tenantId,
    [
      {
        source_id: newMemoryId,
        target_id: target.id,
        relation_type: relationType,
        strength,
        created_by: createdBy,
      },
    ],
    tx,
  );
  if (!invalidated) {
    deps.logger.warn(
      `${deps.label}: SUPERSEDE target ${target.id} is not the saver's to invalidate, kept untouched (reason=target_not_owned)`,
    );
  }
  if (written < 1) {
    return { link: null, invalidated };
  }
  return {
    link: {
      targetMemoryId: target.id,
      targetTitle: target.title,
      relationType,
      strength,
      reason: invalidated
        ? "conflict resolver supersede"
        : "conflict resolver supersede toward a memory the saver does not own",
    },
    invalidated,
  };
}

@Injectable()
export class SmartMemoryService {
  private readonly logger = new Logger(SmartMemoryService.name);
  /**
   * ALY-37.8: running cost per tenant/team for the UTC day. Process-local and
   * per instance (observability, not a quota); bounded LRU; resets at restart.
   */
  private readonly costAggregator = new SaveCostAggregator();

  /** The apply seam shared with RelocationService (ALY-36.21). */
  private readonly apply: MemoryApplyPath;

  /** TEMA-2098: gates the 3-stream RRF hybrid search path. Default off (opt-in). */
  private readonly hybridSearchEnabled: boolean;
  /**
   * ALY-37.6: MEMORY_SAVE_MERGED_DECISION=true switches save() to the single
   * merged decision call (resolver + relations). Read once at boot; anything
   * but true/"true" keeps the legacy two-call path (ships dark, enabled after
   * the eval A/B, independent of LLM_CHAT_PROVIDER). ALY-37.7 landed the NOOP
   * placement join (validateNoopTarget after the sector join), the skipped-step
   * warnings and the deadline; still do not enable it before the post-change
   * report.
   */
  private readonly mergedDecisionEnabled: boolean;
  /** ALY-37.7 (AC-14/AC-22): end-to-end save deadline, validated at boot. */
  private readonly deadlineSettings: SaveDeadlineSettings;
  /** Embedding bound (its own, never the remaining save deadline; AC-14). */
  private readonly embeddingBoundMs: number;
  /** RRF k, env-driven so TEMA-2130's benchmark can sweep it without code edits. */
  private readonly rrfK: number;
  /** [vector, fts, graph] per-stream weights, env-driven for the same reason. */
  private readonly rrfWeights: [number, number, number];

  /**
   * TEMA-2101: gates phase-2 cross-encoder reranking. Deliberately its OWN
   * flag, independent of HYBRID_SEARCH_ENABLED — reranking reorders whatever
   * candidate pool phase 1 produces (vector-only or hybrid RRF), so coupling
   * it to the hybrid flag would block enabling reranking during a rollout
   * where hybrid search is still off. Default off (opt-in), same rollout
   * philosophy as TEMA-2098.
   */
  private readonly rerankEnabled: boolean;
  /** Phase-1 candidate pool size used only when reranking is active (~50, TEMA-2025). */
  private readonly rerankCandidatePoolSize: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly memoriesRepo: MemoriesRepository,
    private readonly memoryRelationsRepo: MemoryRelationsRepository,
    private readonly classifier: RelationClassifierService,
    private readonly conflictResolver: ConflictResolverService,
    private readonly sectorClassifier: SectorClassifierService,
    private readonly skillLinkService: MemorySkillLinkService,
    private readonly embeddingsService: EmbeddingsService,
    private readonly embeddingsRepo: EmbeddingsRepository,
    private readonly configService: ConfigService,
    private readonly rerankerService: RerankerService,
    // Optional only so specs that build this service without the queue keep
    // working; the module always provides it (no queue = no counting).
    @Optional() private readonly accessQueue?: MemoryAccessQueueService,
    // The embedding bound comes from the gateway config; absent in specs.
    @Optional() @Inject(LLM_CONFIG) llmConfig?: LlmConfig,
    // Always provided by the global module; a spec without it still gets the real check, never none.
    @Optional() private readonly planLimits: PlanLimitsService = new PlanLimitsService(prisma),
  ) {
    // Throws at construction (boot) when deadline + tolerance would reach the
    // MCP save timeout (AC-22); names only in the message.
    this.deadlineSettings = parseSaveDeadlineSettings({
      deadlineMs: this.configService.get("MEMORY_SAVE_DEADLINE_MS"),
      toleranceMs: this.configService.get("MEMORY_SAVE_DEADLINE_TOLERANCE_MS"),
    });
    this.embeddingBoundMs =
      llmConfig?.limits?.embeddingBoundMs ??
      DEFAULT_GATEWAY_LIMITS.embeddingBoundMs;
    // Worst case = deadline + tolerance + one embedding bound.
    assertWorstCaseBelowMcp(this.deadlineSettings, this.embeddingBoundMs);
    this.apply = new MemoryApplyPath({
      prisma: this.prisma,
      memoriesRepo: this.memoriesRepo,
      memoryRelationsRepo: this.memoryRelationsRepo,
      embeddingsService: this.embeddingsService,
      embeddingsRepo: this.embeddingsRepo,
      skillLinkService: this.skillLinkService,
      logger: this.logger,
      label: "save()",
      mode: "save",
    });
    this.hybridSearchEnabled = this.getBooleanConfig(
      "HYBRID_SEARCH_ENABLED",
      false,
    );
    // Only true/false (any case) or unset; anything else fails the boot.
    this.mergedDecisionEnabled = parseMergedDecisionFlag(
      this.configService.get<string | boolean | undefined>(
        "MEMORY_SAVE_MERGED_DECISION",
      ),
    );
    this.rrfK = this.getNumberConfig("HYBRID_SEARCH_RRF_K", 60);
    this.rrfWeights = this.parseWeights(
      this.configService.get<string>("HYBRID_SEARCH_WEIGHTS"),
    );
    this.rerankEnabled = this.getBooleanConfig("RERANK_ENABLED", false);
    this.rerankCandidatePoolSize = this.getNumberConfig(
      "RERANK_CANDIDATE_POOL_SIZE",
      50,
    );
  }

  private getBooleanConfig(key: string, defaultValue: boolean): boolean {
    const rawValue = this.configService.get<string | boolean | undefined>(
      key,
    );
    if (rawValue === undefined || rawValue === null) {
      return defaultValue;
    }
    if (typeof rawValue === "boolean") {
      return rawValue;
    }
    return rawValue.toLowerCase() !== "false";
  }

  private getNumberConfig(key: string, defaultValue: number): number {
    const rawValue = this.configService.get<string | number | undefined>(
      key,
    );
    if (rawValue === undefined || rawValue === null) {
      return defaultValue;
    }
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return defaultValue;
    }
    return parsed;
  }

  private parseWeights(raw: string | undefined): [number, number, number] {
    const fallback: [number, number, number] = [1, 1, 1];
    if (!raw) {
      return fallback;
    }
    const parts = raw.split(",").map((p) => Number(p.trim()));
    if (
      parts.length !== 3 ||
      parts.some((n) => !Number.isFinite(n) || n < 0)
    ) {
      return fallback;
    }
    return parts as [number, number, number];
  }

  /**
   * Graph-based save:
   *   1. Generate an embedding for the new content
   *   2. Pull similar memories above the linking threshold (0.60)
   *   3. The conflict resolver arbitrates every candidate in that band
   *      (including near-duplicates >=0.95): ADD/UPDATE/SUPERSEDE/NOOP
   *   4. The sector is resolved: explicit client override → LLM
   *      classification (when confident) → tag heuristic → 'knowledge'
   *   5. Otherwise the memory is persisted and, if candidates remain in
   *      the linking band, the classifier tags and stores edges
   *   6. Classifier failures are logged but never fail the save: the
   *      memory always lands, with empty links in the worst case
   */
  async save(
    ctx: MemoryRequestContext,
    dto: SaveMemoryDto,
  ): Promise<SaveMemoryResponseDto> {
    const response = await this.saveWithoutHeaderWarning(ctx, dto);
    // AC-26 (warn mode): a foreign explicit team was ignored by AuthGuard. The
    // warning is added on every outcome of the save, only when it happened.
    return ctx.teamHeaderRejected
      ? withWarnings(response, [
          ...(response.warnings ?? []),
          buildSaveWarning("TEAM_HEADER_IGNORED"),
        ])
      : response;
  }

  /**
   * ALY-37.7: owns the per-save clock and the skipped-step warnings around
   * the save flow (saveCore).
   */
  private async saveWithoutHeaderWarning(
    ctx: MemoryRequestContext,
    dto: SaveMemoryDto,
  ): Promise<SaveMemoryResponseDto> {
    // AC-14: ONE clock per save, from the request entry when the entry point
    // stamped it (ctx.requestStartedAt), otherwise from this call.
    const deadline = new SaveDeadline(this.deadlineSettings, {
      startedAt: ctx.requestStartedAt,
    });
    const context: EmbeddingCallContext = {
      tenantId: ctx.tenantId,
      userId: ctx.userId,
    };
    const run: SaveRun = {
      deadline,
      context,
      // Embedding is mandatory with ITS OWN bound (never the remaining save
      // deadline): its failure is the s1 503, a save degrades only after it.
      embedOpts: { timeoutMs: this.embeddingBoundMs, context },
      sectorAbort: new AbortController(),
      sector: null,
      skipped: { resolver: false, sector: false, relations: false },
      degradedAdd: false,
      telemetry: new SaveTelemetryCollector(() => deadline.nowMs()),
      sectorStartedAt: null,
      failure: null,
      logged: false,
      persisted: false,
    };
    try {
      const response = await this.saveCore(ctx, dto, run);
      // D-38: one code per step the deadline skipped; the response shape is
      // otherwise unchanged.
      const codes: SaveWarningCode[] = [];
      if (run.skipped.resolver) codes.push("SAVE_SKIPPED_RESOLVER");
      if (run.skipped.sector) codes.push("SAVE_SKIPPED_SECTOR");
      if (run.skipped.relations) codes.push("SAVE_SKIPPED_RELATIONS");
      return codes.length > 0
        ? withWarnings(response, [
            ...(response.warnings ?? []),
            ...codes.map((code) => buildSaveWarning(code)),
          ])
        : response;
    } catch (err) {
      // AC-18: a failed save (503/429/SAVE_BUSY, unexpected) is logged once
      // with its closed reason and error class; the error propagates untouched.
      if (!run.logged) {
        const failure: NonNullable<SaveRun["failure"]> = run.failure ?? {
          errorClass: errorClassOf(err),
          reason: "save_unexpected_error",
        };
        this.emitSaveResolution(ctx, run, {
          action: "failed",
          topSimilarity: null,
          resolver: null,
          sector: null,
          memoryId: null,
          targetMemoryId: null,
          reason: failure.reason,
          errorClass: failure.errorClass,
          ...(failure.supersedeReasons
            ? { supersedeCount: 0, supersedeReasons: failure.supersedeReasons }
            : {}),
          // The failure came after a committed write.
          persisted: run.persisted,
        });
      }
      throw err;
    } finally {
      // Early exit (503, noop, UPDATE applied): a still pending sector call is
      // aborted so its limiter slot is freed; the timer never outlives the save.
      run.sectorAbort.abort();
      deadline.dispose();
    }
  }

  /** The ADD a deadline-skipped resolver step degrades to (AC-14, D-38). */
  private deadlineAdd(run: SaveRun): SaveConflictResolution {
    run.skipped.resolver = true;
    run.degradedAdd = true;
    return {
      action: "ADD",
      confidence: 1,
      source: "fallback",
      degradeReason: "deadline_exceeded",
    };
  }

  /**
   * D-38: a degraded ADD writes no relation. Returns the emptied list; the
   * client is told (SAVE_SKIPPED_RELATIONS) when decided relations were
   * dropped, or always when `always` (the decision itself was skipped).
   */
  private dropRelations(
    run: SaveRun,
    current: readonly MergedRelation[],
    always = false,
  ): MergedRelation[] {
    if (always || current.length > 0) run.skipped.relations = true;
    run.degradedAdd = true;
    return [];
  }

  /**
   * A3/the deterministic checks of a merged NOOP toward a
   * teammate's team memory, on its FULL content (actor-scoped read, content
   * included). Returns the closed rejection reason, or null when valid.
   */
  private async teammateNoopRejection(
    ctx: MemoryRequestContext,
    dto: SaveMemoryDto,
    target: SimilarMemory,
  ): Promise<MemorySaveResolutionReason | null> {
    let row: { content?: string; tags?: string[] | null; team_id: string | null } | undefined;
    try {
      const rows = await this.memoriesRepo.findManyByIdsScoped(
        [target.id],
        ctx.userId,
        ctx.activeTeamId ? [ctx.activeTeamId] : [],
        { includeContent: true, tenantId: ctx.tenantId },
      );
      row = rows.find((r) => r.id === target.id);
    } catch (err) {
      this.logger.warn(
        `save(): teammate NOOP content read failed, degrading to ADD: ${describeErrorSafely(err)}`,
      );
      return "merged_noop_not_contained";
    }
    if (
      !row ||
      typeof row.content !== "string" ||
      // The row must still sit in the team the placement was validated for.
      row.team_id !== (target.teamId ?? null) ||
      mergeDatedUpdate(row.content, dto.content).kind !== "contained"
    ) {
      return "merged_noop_not_contained";
    }
    const rowTags = new Set(normalizeTags(row.tags ?? []));
    if (!normalizeTags(dto.tags ?? []).every((tag) => rowTags.has(tag))) {
      return "merged_noop_tags_missing";
    }
    return null;
  }

  /** The noop response toward `target` (AC-32/D-03: a FIXED reason string). */
  private noopResponse(target: SimilarMemory): SaveMemoryResponseDto {
    return {
      action: "noop",
      memoryId: target.id,
      title: target.title,
      similarity: target.similarity,
      reason: "Content already captured by an existing memory",
    };
  }

  /**
   * AC-11: starts the sector classification at the very beginning of the
   * save, concurrently with the embedding and the candidate search. The
   * returned promise NEVER rejects (no unhandled rejection whatever wins):
   * a classifier failure leaves `classification` undefined (tag heuristic).
   */
  private startSector(
    dto: SaveMemoryDto,
    run: SaveRun,
  ): Promise<SectorOutcome> | null {
    if (dto.sector) return null;
    const { deadline } = run;
    if (deadline.expired) {
      const at = run.telemetry.start();
      run.telemetry.record("sector", at, { outcome: "skipped" });
      return Promise.resolve(this.sectorSkipped());
    }
    const signal = deadline.childSignal(run.sectorAbort.signal);
    const started = run.telemetry.start();
    run.sectorStartedAt = started;
    let sample: LlmCallSample = {};
    const attempt = (async (): Promise<SectorOutcome> => {
      try {
        const classification = await this.sectorClassifier.classifySector(
          { title: dto.title, content: dto.content, tags: dto.tags },
          {
            signal,
            timeoutMs: Math.min(
              SECTOR_CLASSIFICATION_TIMEOUT_MS,
              deadline.stepTimeoutMs(),
            ),
            context: run.context,
            onCall: (s) => {
              sample = s;
            },
          },
        );
        if (!run.telemetry.has("sector")) {
          const hit = sample.cacheHit === true;
          run.telemetry.record("sector", started, {
            outcome: hit
              ? "cache_hit"
              : classification.source === "fallback" || sample.errorClass
                ? "degraded"
                : "ok",
            errorClass: sample.errorClass,
            llm: hit ? undefined : sample,
          });
        }
        // A deadline abort never reaches here: the race below resolves at the
        // abort event first, so a heuristic answer is a plain fallback.
        return {
          classification,
          skippedByDeadline: false,
          placementKnown: classification.source !== "fallback",
        };
      } catch (err) {
        // Defensive: the classifier contract never throws; if it does,
        // resolveMemoryPlacement's tag heuristic still resolves a sector.
        this.logger.warn(
          `classifySector failed, falling back to tag heuristic: ${describeErrorSafely(err)}`,
        );
        if (!run.telemetry.has("sector")) {
          run.telemetry.record("sector", started, {
            outcome: "failed",
            errorClass: errorClassOf(err),
          });
        }
        return { skippedByDeadline: false, placementKnown: false };
      }
    })();
    return deadline
      .race(attempt)
      .then((raced) => {
        if (raced.timedOut) {
          if (!run.telemetry.has("sector")) {
            // The call was in flight when the deadline cut it (may be billed).
            run.telemetry.record("sector", started, { outcome: "aborted" });
          }
          return this.sectorSkipped();
        }
        return raced.value;
      });
  }

  private sectorSkipped(): SectorOutcome {
    return { skippedByDeadline: true, placementKnown: false };
  }

  /**
   * The sector join. Awaited only where the placement is needed (NOOP
   * validation toward a teammate row, the insert). Records the skip when the
   * deadline stopped the classifier (D-38).
   */
  private async joinSector(
    dto: SaveMemoryDto,
    run: SaveRun,
  ): Promise<SectorOutcome | null> {
    if (dto.sector || run.sector === null) return null;
    const outcome = await run.sector;
    if (outcome.skippedByDeadline) run.skipped.sector = true;
    return outcome;
  }

  private async saveCore(
    ctx: MemoryRequestContext,
    dto: SaveMemoryDto,
    run: SaveRun,
  ): Promise<SaveMemoryResponseDto> {
    const { userId, activeTeamId } = ctx;
    const { deadline } = run;
    const contentForEmbedding = buildMemoryEmbeddingText(dto.title, dto.content);
    // AC-11: the sector classification starts FIRST and is joined only where
    // the placement is needed; an explicit dto.sector never runs it.
    run.sector = this.startSector(dto, run);
    // AC-15/AC-16: embed BEFORE anything is written or locked. A provider
    // failure is a 503 EMBEDDING_UNAVAILABLE with no row written, and it is
    // never a degrade (AC-14): every degrade below happens after this.
    const embedStarted = run.telemetry.start();
    let embedded: Awaited<ReturnType<typeof embedDocumentDualOrUnavailable>>;
    try {
      // ALY-38 (AC-14): v1 and v2 in parallel inside the one embedding bound.
      embedded = await embedDocumentDualOrUnavailable(
        this.embeddingsService,
        contentForEmbedding,
        this.logger,
        run.embedOpts,
      );
    } catch (err) {
      const errorClass = errorClassOf(err);
      run.telemetry.record("embedding", embedStarted, {
        outcome: "failed",
        errorClass,
      });
      run.failure = {
        errorClass,
        reason:
          err instanceof RateLimitedHttpException
            ? "embedding_rate_limited"
            : "embedding_failed",
      };
      throw err;
    }
    // The port reports no usage for an embedding: duration and label only.
    run.telemetry.record("embedding", embedStarted, {
      outcome: "ok",
      llm: { servedModel: embedded.model },
    });
    const embedding = embedded.vector;
    // D-04: stored next to the vector, always the label the port returned.
    const embeddingModel = embedded.model;
    // ALY-38.9: v2 of the same text (absent when not configured or failed).
    const embeddedV2 = embedded.v2 ?? null;
    // Embeddings AFTER the resolver step (repairs, UPDATE merge) are clamped to
    // the time left minus the tolerance; null = no room (AC-14).
    const embedBudget = (): EmbedBudget | null => {
      const budget = deadline.embeddingBudget(this.embeddingBoundMs);
      return budget
        ? {
            options: { timeoutMs: budget.timeoutMs, context: run.context },
            deadlineDriven: budget.deadlineDriven,
          }
        : null;
    };
    // AC-10 / D-04: the dedupe candidate search reads the ACTIVE version's
    // column, so its query vector is the vector of that version (document
    // space for v2, like the stored rows). With v2 active the save already
    // failed above when v2 was missing (v2Required).
    if (this.embeddingsService.activeVersion === "v2" && !embeddedV2) {
      // v2 active but no v2 vector (a facade that returned none): never fall
      // back to the v1 vector against the v2 column. Nothing was written yet.
      run.failure = { errorClass: "InvalidVector", reason: "embedding_failed" };
      throw embeddingUnavailable();
    }
    const searchVector =
      this.embeddingsService.activeVersion === "v2" && embeddedV2
        ? embeddedV2.vector
        : embedding;
    const embeddingVector =
      this.embeddingsService.formatEmbeddingForPg(searchVector);

    const searchStarted = run.telemetry.start();
    let similarMemories: SimilarMemory[];
    try {
      similarMemories = await this.findSimilarMemories(
        userId,
        embeddingVector,
        activeTeamId,
        ctx.tenantId,
        ctx.teamIds,
      );
    } catch (err) {
      run.telemetry.record("candidate_search", searchStarted, {
        outcome: "failed",
        errorClass: errorClassOf(err),
      });
      throw err;
    }
    run.telemetry.record("candidate_search", searchStarted, { outcome: "ok" });

    const top = similarMemories[0];

    // Conflict resolution on the whole linking band (TEMA-2059/2062): every
    // candidate at or above 0.60 similarity — including former "reject-cego"
    // territory at >=0.95 — is arbitrated by the resolver. ADD keeps the
    // create flow, UPDATE aggregates in place, SUPERSEDE creates and
    // invalidates, NOOP writes nothing. Every degraded path falls back to
    // ADD; save never fails because of the resolver, and it never manufactures
    // `rejected` on its own anymore (kept in the DTO only for compatibility).
    // AC-35 (ALY-36.12): BEFORE the resolver, without the LLM, check whether
    // the saver's own top candidates already contain this text. A retry after an
    // UPDATE (the dated section is already there) must be a noop whatever the
    // resolver would answer now (ADD, NOOP elsewhere, another target), and the
    // LLM call is skipped. Rules and boundaries are mergeDatedUpdate's (AC-12/13).
    const contained = await this.apply.findContainedOwnCandidate(
      userId,
      ctx.tenantId,
      dto,
      similarMemories,
    );
    if (contained) {
      this.logger.log(
        `save(): noop — saver text already contained in ${contained.id}`,
      );
      await this.apply.repairOwnTargetIfMissing(
        userId,
        ctx.tenantId,
        contained.id,
        embedBudget,
      );
      this.emitSaveResolution(ctx, run, {
        action: "noop",
        topSimilarity: top?.similarity ?? null,
        resolver: { action: "NOOP", source: "none", confidence: 1 },
        sector: null,
        memoryId: contained.id,
        targetMemoryId: contained.id,
        reason: "contained_noop" satisfies MemorySaveResolutionReason,
      });
      return {
        action: "noop",
        memoryId: contained.id,
        title: contained.title,
        similarity: contained.similarity,
        reason: "Content already captured by an existing memory",
      };
    }

    // ALY-37.6: with the merged path on, ONE call decides the action and the
    // relations; `mergedRelations` stays null on the legacy path.
    let mergedRelations: MergedRelation[] | null = null;
    let mergedTargetOwned: boolean | undefined;
    let resolution: SaveConflictResolution;
    const useMerged =
      this.mergedDecisionEnabled && similarMemories.length > 0;
    const resolverStarted = run.telemetry.start();
    const resolverCall: { sample: LlmCallSample | null } = { sample: null };
    if (similarMemories.length > 0 && deadline.expired) {
      // No LLM call is started after the deadline (AC-14): ADD, which still
      // goes through the exact-duplicate twin check below.
      run.telemetry.record("resolver", resolverStarted, { outcome: "skipped" });
      resolution = this.deadlineAdd(run);
      if (useMerged) mergedRelations = this.dropRelations(run, [], true);
    } else if (useMerged) {
      const raced = await deadline.race(
        this.decideMerged(ctx, dto, similarMemories, run, resolverCall),
      );
      if (raced.timedOut) {
        run.telemetry.record("resolver", resolverStarted, {
          outcome: "failed",
          errorClass: "DeadlineExceeded",
        });
        resolution = this.deadlineAdd(run);
        mergedRelations = this.dropRelations(run, [], true);
      } else {
        this.recordResolverStep(
          run,
          resolverStarted,
          resolverCall.sample,
          raced.value.resolution,
        );
        resolution = raced.value.resolution;
        mergedRelations = raced.value.relations;
        mergedTargetOwned = raced.value.targetOwned;
        if (resolution.degradeReason !== undefined) {
          // A4: EVERY merged-path degrade (invalid output, rate limit, quota,
          // fallback model rejected, ...) is visible to the client.
          run.degradedAdd = true;
          run.skipped.resolver = true;
          run.skipped.relations = true;
        }
      }
    } else {
      const raced = await deadline.race(
        this.resolveConflict(dto, similarMemories, run, resolverCall),
      );
      if (raced.timedOut) {
        run.telemetry.record("resolver", resolverStarted, {
          outcome: "failed",
          errorClass: "DeadlineExceeded",
        });
        resolution = this.deadlineAdd(run);
      } else {
        // No candidates: the resolver never ran (source "none"), no step.
        if (similarMemories.length > 0) {
          this.recordResolverStep(
            run,
            resolverStarted,
            resolverCall.sample,
            raced.value,
          );
        }
        resolution = raced.value;
      }
    }

    // A schema violation of the resolver output already degraded to ADD; its
    // reason (invalid_output | not_in_candidates) rides into the telemetry.
    let degradeReason: MemorySaveResolutionReason | undefined =
      resolution.degradeReason;
    // ALY-51.2 (AC-02): one closed enum per supersede attempted by this save.
    // The shrink guard already turned the SUPERSEDE into an ADD upstream.
    const supersedeReasons: SupersedeAttemptReason[] = [];
    if (
      degradeReason === "merged_supersede_shrink_guard" ||
      degradeReason === "supersede_shrink_guard"
    ) {
      supersedeReasons.push("guard_shrink");
    }

    if (
      resolution.action === "NOOP" &&
      resolution.targetMemoryId &&
      mergedRelations !== null &&
      mergedTargetOwned === false
    ) {
      // AC-13 (merged path): a NOOP toward a memory the saver did not author
      // is valid only when both memories are team-scope in the SAME team,
      // validated AFTER the sector join. Unknown placement (classifier
      // returned personal/another team, timed out, answered with its tag
      // heuristic) and every mismatch give ADD with a distinct reason.
      const target = similarMemories.find(
        (m) => m.id === resolution.targetMemoryId,
      );
      const placementFacts = await this.placementFactsForNoop(ctx, dto, run);
      const validation = validateNoopTarget(
        {
          action: "NOOP",
          target: {
            owned: false,
            scope: target?.scope ?? null,
            teamId: target?.teamId ?? null,
          },
        },
        placementFacts,
      );
      // The placement is not enough. The model judged this NOOP
      // from a teammate's text (untrusted), so deterministic no-LLM checks
      // must hold on the FULL target content, read through the actor-scoped
      // visibility read (never the 500-char snippet): the saver's text is
      // contained (the same rule as the own-row check) AND the saver's tags are
      // a subset of the target's (the saver cannot update a teammate row, so
      // tags or title would be lost). Any failure of the read is ADD.
      let noopReason: MemorySaveResolutionReason | null = null;
      if (!target) {
        noopReason = "merged_noop_not_contained";
      } else if (validation.ok) {
        noopReason = await this.teammateNoopRejection(ctx, dto, target);
      } else {
        noopReason = validation.reason;
      }
      if (target && noopReason === null) {
        this.logger.log(
          `save(): noop — already captured by teammate memory ${target.id} in the same team (similarity=${target.similarity.toFixed(3)}, source=${resolution.source})`,
        );
        this.emitSaveResolution(ctx, run, {
          action: "noop",
          topSimilarity: top?.similarity ?? null,
          resolver: this.resolverTelemetry(resolution),
          sector: null,
          memoryId: target.id,
          targetMemoryId: target.id,
        });
        return this.noopResponse(target);
      }
      // A rejected merged NOOP is a degrade the client can see, even
      // when no relation was decided.
      run.skipped.resolver = true;
      mergedRelations = this.dropRelations(run, mergedRelations);
      degradeReason = noopReason ?? "merged_noop_not_contained";
    } else if (resolution.action === "NOOP" && resolution.targetMemoryId) {
      // AC-07 / AC-19: shared with relocation (MemoryApplyPath.decideNoop).
      const decision = await this.apply.decideNoop(
        userId,
        ctx.tenantId,
        resolution,
        similarMemories,
        dto.content,
      );
      if (decision.kind === "add") {
        // D-38: no relations after a degraded ADD. An empty array, never
        // null (null would route to the legacy classifier call).
        if (mergedRelations !== null) {
          // A rejected merged NOOP is visible to the client.
          run.skipped.resolver = true;
          mergedRelations = this.dropRelations(run, mergedRelations);
        }
        if (decision.reason) degradeReason = decision.reason;
      } else {
        const { target, strictFallback } = decision;
        this.logger.log(
          `save(): noop — already captured by ${target.id} (similarity=${target.similarity.toFixed(3)}, source=${resolution.source})`,
        );
        // D-21 (ALY-36.11 hand-off): an own row left without a vector is
        // repaired by the save that just relied on it.
        await this.apply.repairOwnTargetIfMissing(
          userId,
          ctx.tenantId,
          target.id,
          embedBudget,
        );
        this.emitSaveResolution(ctx, run, {
          action: "noop",
          topSimilarity: top?.similarity ?? null,
          resolver: this.resolverTelemetry(resolution),
          sector: null,
          memoryId: target.id,
          targetMemoryId: target.id,
          ...(strictFallback
            ? {
                reason:
                  "fallback_noop_identical" satisfies MemorySaveResolutionReason,
              }
            : {}),
        });
        return this.noopResponse(target);
      }
    }

    if (resolution.action === "UPDATE" && resolution.targetMemoryId) {
      const writeStarted = run.telemetry.start();
      let outcome: Awaited<
        ReturnType<MemoryApplyPath["applyAggregatedUpdate"]>
      >;
      try {
        outcome = await this.apply.applyAggregatedUpdate(
          ctx,
          dto,
          resolution,
          similarMemories.find((m) => m.id === resolution.targetMemoryId)
            ?.similarity ?? 0,
          {
            // The lock wait plus the tolerance fits the remaining deadline.
            lockTimeoutMs: () => deadline.lockTimeoutMs(LOCK_TIMEOUT_MS),
            embedding: embedBudget,
            onCommitted: () => {
              run.persisted = true;
            },
          },
        );
      } catch (err) {
        run.telemetry.record("write", writeStarted, {
          outcome: "failed",
          errorClass: errorClassOf(err),
        });
        throw err;
      }
      run.telemetry.record("write", writeStarted, {
        outcome: outcome.kind === "degrade" ? "degraded" : "ok",
      });
      if (outcome.kind === "noop") {
        this.emitSaveResolution(ctx, run, {
          action: "noop",
          topSimilarity: top?.similarity ?? null,
          resolver: this.resolverTelemetry(resolution),
          sector: null,
          memoryId: outcome.response.memoryId ?? null,
          targetMemoryId: resolution.targetMemoryId,
          reason: "contained_noop" satisfies MemorySaveResolutionReason,
        });
        return outcome.response;
      }
      if (outcome.kind === "applied") {
        const updated = outcome.response;
        this.emitSaveResolution(ctx, run, {
          action: "updated",
          topSimilarity: top?.similarity ?? null,
          resolver: this.resolverTelemetry(resolution),
          sector: updated.sector
            ? { value: updated.sector, source: "existing", confidence: null }
            : null,
          memoryId: updated.memoryId ?? null,
          targetMemoryId: resolution.targetMemoryId,
        });
        return updated;
      }
      // Degrade to the ADD flow below — the warn was already logged.
      degradeReason = outcome.reason;
      if (outcome.reason === "deadline_exceeded") {
        run.skipped.resolver = true;
        run.degradedAdd = true;
      }
      if (mergedRelations !== null) {
        mergedRelations = this.dropRelations(
          run,
          mergedRelations,
          outcome.reason === "deadline_exceeded",
        );
      }
    }

    const priorityScore = this.calculatePriorityScore(dto);
    // Sector resolution order: explicit client override → LLM classifier
    // (confident) → tag heuristic → 'knowledge' (TEMA-2054). An explicit
    // override never triggers the LLM (cost/latency).
    let classifiedSector: MemorySector | undefined;
    let sectorClassification:
      | { sector: MemorySector; confidence?: number; source?: string }
      | undefined;
    // AC-11: the classification started at the beginning of the save; the
    // join waits at most until the deadline (then the tag heuristic answers).
    const sectorOutcome = await this.joinSector(dto, run);
    if (sectorOutcome?.classification) {
      // Kept whole for telemetry (TEMA-2128): source/confidence matter.
      sectorClassification = sectorOutcome.classification;
      classifiedSector = sectorOutcome.classification.sector;
    }
    // Placement (sector/scope/team/pinned) is derived server-side; a
    // team sector without a usable active team degrades to personal —
    // save never fails because of scope (TEMA-2111).
    const placement = resolveMemoryPlacement({
      sector: dto.sector ?? classifiedSector,
      tags: dto.tags,
      activeTeamId: ctx.activeTeamId,
      teamIds: ctx.teamIds,
    });
    // Dedup-guarded insert (TEMA-2138). Everything above — the similarity
    // search, the embedding, the conflict resolution — happened outside any
    // lock, so an identical save may have landed in the meantime; a retry
    // after a client-side timeout looks exactly like that. The repository
    // re-checks for a byte-identical twin while holding an advisory lock on
    // the write, so at most one of N identical saves inserts.
    // ALY-36.11 (AC-15): the vector is written by the INSERT itself, in the
    // same transaction as the row, so a vector failure can never leave an
    // un-embedded row behind.
    let guarded: Awaited<
      ReturnType<MemoriesRepository["createUnlessExactDuplicate"]>
    >;
    // ALY-342 (AC-22): a replacement is one transaction with the insert, so it is applied as a whole or not at all.
    const replaceTarget =
      resolution.action === "SUPERSEDE" && resolution.targetMemoryId
        ? similarMemories.find((m) => m.id === resolution.targetMemoryId)
        : undefined;
    let supersede: Awaited<ReturnType<typeof linkSuperseded>> | null = null;
    let supersedeStarted = 0;
    const twinStarted = run.telemetry.start();
    try {
      guarded = await this.memoriesRepo.createUnlessExactDuplicate(
        userId,
        {
          title: dto.title,
          content: dto.content,
          tags: dto.tags,
          priority_score: priorityScore,
          sector: placement.sector,
          scope: placement.scope,
          team_id: placement.teamId,
          tenant_id: ctx.tenantId,
          pinned: placement.pinned,
        },
        {
          embedding,
          model: embeddingModel,
          ...(embeddedV2
            ? { v2: { embedding: embeddedV2.vector, model: embeddedV2.model } }
            : {}),
        },
        // The twin must be a row the saver can still see.
        ctx.teamIds,
        // AC-14 (A1): the advisory-lock WAIT is bounded by the deadline; the
        // twin check itself is never skipped.
        {
          lockWaitMs: deadline.twinLockWaitMs(),
          assertRoom: (tx) =>
            this.planLimits.assertRoom(tx, { tenantId: ctx.tenantId, feature: PLAN_FEATURES.MAX_MEMORIES }),
          ...(replaceTarget
            ? {
                replace: {
                  targetId: replaceTarget.id,
                  afterInsert: async (tx: Prisma.TransactionClient, memoryId: string, replaced: boolean) => {
                    supersedeStarted = run.telemetry.start();
                    supersede = await linkSuperseded(
                      { memoryRelationsRepo: this.memoryRelationsRepo, logger: this.logger, label: "save()" },
                      tx,
                      userId,
                      ctx.tenantId,
                      memoryId,
                      replaceTarget,
                      resolution.confidence,
                      replaced,
                    );
                  },
                },
              }
            : {}),
        },
      );
      run.telemetry.record("twin_check", twinStarted, { outcome: "ok" });
    } catch (err) {
      // The bounded advisory-lock wait timed out (55P03): fail loud
      // as a 503 with an i18n key; nothing was written, no duplicate.
      const lockTimeout = safeIsLockTimeout(err);
      run.telemetry.record("twin_check", twinStarted, {
        outcome: "failed",
        errorClass: lockTimeout ? "LockTimeout" : errorClassOf(err),
      });
      if (lockTimeout) {
        run.failure = { errorClass: "LockTimeout", reason: "twin_lock_timeout" };
        this.logger.warn(
          "save(): twin check lock wait timed out (reason=twin_lock_timeout)",
        );
        throw saveBusy();
      }
      if (replaceTarget && !(err instanceof HttpException)) {
        // everything rolled back: the old memory is current again, and the same save can be sent again
        run.failure = {
          errorClass: errorClassOf(err),
          reason: "save_unexpected_error",
          supersedeReasons: [...supersedeReasons, "persist_failed"],
        };
        this.logger.warn(
          `save(): replacement of ${replaceTarget.id} failed, nothing was stored: ${describeErrorSafely(err)}`,
        );
        throw saveBusy();
      }
      throw err;
    }
    const { memory, deduplicated, twinEmbeddingMissing } = guarded;
    // The insert committed (a deduplicated twin means nothing new was written).
    if (!deduplicated) run.persisted = true;

    if (deduplicated) {
      // AC-16: the twin is the saver's own row (user_id is part of its
      // identity). When it has no vector, the identical re-save repairs it with
      // the vector embedded above (before the lock): conditional on
      // `embedding IS NULL` and on the row still holding this exact text.
      if (twinEmbeddingMissing) {
        await this.apply.repairVector(
          userId,
          ctx.tenantId,
          memory.id,
          dto.title,
          dto.content,
          embedding,
          // D-04: the label of the vector embedded above (+ its v2 pair).
          { model: embeddingModel, v2: embeddedV2 },
        );
      }
      this.logger.log(
        `save(): noop — byte-identical twin ${memory.id} already present at write time`,
      );
      this.emitSaveResolution(ctx, run, {
        action: "noop",
        topSimilarity: top?.similarity ?? null,
        resolver: this.resolverTelemetry(resolution),
        sector: null,
        memoryId: memory.id,
        targetMemoryId: memory.id,
        dedupedAtWrite: true,
      });
      return {
        action: "noop",
        memoryId: memory.id,
        title: memory.title || dto.title,
        similarity: 1,
        reason: "Identical memory already exists",
      };
    }

    let supersedeLink: MemoryLinkDto | null = null;
    let supersedeApplied = false;
    let handledTargetId: string | null = null;
    // the cast: the compiler does not see the assignment inside the callback above
    const outcome = supersede as Awaited<ReturnType<typeof linkSuperseded>> | null;
    if (replaceTarget && outcome) {
      run.telemetry.record("write", supersedeStarted, {
        outcome: outcome.invalidated ? "ok" : "degraded",
      });
      supersedeLink = outcome.link;
      supersedeApplied = outcome.invalidated;
      handledTargetId = replaceTarget.id;
      supersedeReasons.push(outcome.invalidated ? "applied" : "target_not_owned");
      if (!outcome.invalidated) {
        // AC-07: the target is not the saver's; it stays untouched.
        degradeReason = "target_not_owned";
        if (mergedRelations !== null) {
          mergedRelations = this.dropRelations(run, mergedRelations);
        }
      }
    }

    const linkCandidates = handledTargetId
      ? similarMemories.filter((m) => m.id !== handledTargetId)
      : similarMemories;

    let links: MemoryLinkDto[] = [];
    if (mergedRelations !== null) {
      // The relations were decided by the merged call (already validated and
      // mapped to ids); only their persistence happens here, after the row
      // exists. A degraded decision carries none (D-38).
      const decided = mergedRelations
        .filter((r) => r.candidateId !== handledTargetId)
        .flatMap((r) => {
          const candidate = linkCandidates.find((m) => m.id === r.candidateId);
          return candidate ? [{ candidate, relationType: r.type }] : [];
        });
      if (decided.length > 0) {
        const linkStarted = run.telemetry.start();
        try {
          links = await this.classifier.linkDecided({
            userId,
            tenantId: ctx.tenantId,
            newMemoryId: memory.id,
            relations: decided,
            maxRelations: RELATION_CAP_PER_SAVE - (supersedeLink ? 1 : 0),
          });
          run.telemetry.record("relations", linkStarted, { outcome: "ok" });
        } catch (err) {
          run.telemetry.record("relations", linkStarted, {
            outcome: "failed",
            errorClass: errorClassOf(err),
          });
          this.logger.warn(
            `linkDecided failed for ${memory.id}, memory persisted without links: ${describeErrorSafely(err)}`,
          );
          links = [];
        }
      }
    } else if (linkCandidates.length > 0) {
      if (deadline.expired) {
        // No LLM call is started after the deadline (AC-14, D-38).
        run.skipped.relations = true;
        run.degradedAdd = true;
      } else {
        const relStarted = run.telemetry.start();
        let relSample: LlmCallSample | null = null;
        try {
          const raced = await deadline.race(
            this.classifier.classifyAndLink(
              {
                userId,
                tenantId: ctx.tenantId,
                newMemoryId: memory.id,
                newTitle: dto.title,
                newContent: dto.content,
                newTags: dto.tags,
                similar: linkCandidates,
                // One relation budget per save (D-13, RELATION_CAP_PER_SAVE).
                maxRelations: RELATION_CAP_PER_SAVE - (supersedeLink ? 1 : 0),
              },
              {
                signal: deadline.signal,
                timeoutMs: deadline.stepTimeoutMs(),
                context: run.context,
                onCall: (s) => {
                  relSample = s;
                },
                // ALY-51: the classifier's `supersedes` answers the guard downgraded.
                onSupersedeGuarded: () => {
                  supersedeReasons.push("guard_shrink");
                },
              },
            ),
          );
          if (raced.timedOut) {
            run.telemetry.record("relations", relStarted, {
              outcome: "failed",
              errorClass: "DeadlineExceeded",
            });
            // The call was aborted at the deadline; the response goes out now
            // and an in-flight embedding-fallback write may still finish.
            run.skipped.relations = true;
            run.degradedAdd = true;
          } else {
            links = raced.value;
            // A `supersedes` edge that survived persistence invalidated its target.
            for (const l of links) {
              if (l.relationType === "supersedes") supersedeReasons.push("applied");
            }
            const sample = relSample as LlmCallSample | null;
            run.telemetry.record("relations", relStarted, {
              outcome: sample?.errorClass !== undefined ? "degraded" : "ok",
              errorClass: sample?.errorClass,
              llm: sample ?? undefined,
            });
          }
        } catch (err) {
          run.telemetry.record("relations", relStarted, {
            outcome: "failed",
            errorClass: errorClassOf(err),
          });
          this.logger.warn(
            `classifyAndLink failed for ${memory.id}, memory persisted without links: ${describeErrorSafely(err)}`,
          );
          links = [];
        }
      }
    }
    if (supersedeLink) {
      links = [supersedeLink, ...links];
    }

    // Auto-link to matching skills (fire-and-forget, never blocks save)
    // D-38: no skill links after a degraded ADD (merged path or a step the
    // deadline skipped).
    let skillLinksCount = 0;
    if (!run.degradedAdd) {
      try {
        skillLinksCount = await this.skillLinkService.autoLinkSkills(
          autoLinkScope(ctx),
          memory.id,
          dto.tags,
        );
      } catch (err) {
        this.logger.warn(
          `autoLinkSkills failed for ${memory.id}: ${describeErrorSafely(err)}`,
        );
      }
    }

    const parts: string[] = [];
    if (links.length > 0) parts.push(`${links.length} memory link${links.length === 1 ? "" : "s"}`);
    if (skillLinksCount > 0) parts.push(`${skillLinksCount} skill link${skillLinksCount === 1 ? "" : "s"}`);

    const reason =
      parts.length > 0
        ? `Created with ${parts.join(" and ")}`
        : similarMemories.length > 0
          ? "No classifier-approved relations"
          : "No similar memories found";

    this.emitSaveResolution(ctx, run, {
      action: supersedeApplied ? "superseded" : "created",
      topSimilarity: top?.similarity ?? null,
      resolver: this.resolverTelemetry(resolution),
      sector: {
        value: placement.sector,
        source: dto.sector
          ? "override"
          : (sectorClassification?.source ?? "heuristic"),
        confidence: sectorClassification?.confidence ?? null,
      },
      memoryId: memory.id,
      targetMemoryId: handledTargetId,
      ...(degradeReason ? { reason: degradeReason } : {}),
      ...(supersedeReasons.length > 0
        ? {
            supersedeCount: supersedeReasons.filter((r) => r === "applied")
              .length,
            supersedeReasons,
          }
        : {}),
    });

    return {
      action: supersedeApplied ? "superseded" : "created",
      memoryId: memory.id,
      title: memory.title || dto.title,
      tags: memory.tags ?? dto.tags,
      sector: placement.sector,
      scope: placement.scope,
      links,
      reason,
      createdAt: memory.created_at?.toISOString() ?? new Date().toISOString(),
      updatedAt: memory.updated_at?.toISOString() ?? new Date().toISOString(),
      // AC-26: a team sector that found no usable team was stored as personal.
      ...(deriveScopeFromSector(placement.sector) === "team" &&
      placement.scope === "personal"
        ? { warnings: [buildSaveWarning("TEAM_SCOPE_DOWNGRADED")] }
        : {}),
      ...(supersedeApplied && supersedeLink
        ? {
            supersededMemoryId: supersedeLink.targetMemoryId,
            supersededTitle: supersedeLink.targetTitle,
          }
        : {}),
    };
  }

  /**
   * Structured save-resolution telemetry (TEMA-2128). Only ids, numbers
   * and enums are emitted — never title/content/tags (PII). Wrapped so a
   * failing sink can never break the save.
   */
  private logSaveResolution(payload: Record<string, unknown>): void {
    try {
      this.logger.log(
        JSON.stringify({ event: "memory_save_resolution", ...payload }),
      );
    } catch {
      // Telemetry must never break the save.
    }
  }

  /**
   * Structured phase-2 rerank telemetry (TEMA-2102). Same shape/contract as
   * logSaveResolution: only ids, numbers and enums — never query text,
   * titles or content (PII). Wrapped so a failing sink can never break the
   * search. Only called when reranking actually ran (RERANK_ENABLED and a
   * non-empty pool) — the disabled/empty-pool paths emit nothing.
   */
  private logSearchRerankResolution(payload: {
    source: "cohere" | "skipped" | "fallback";
    latencyMs: number;
    poolSize: number;
    topN: number;
  }): void {
    try {
      this.logger.log(
        JSON.stringify({ event: "memory_search_rerank_resolution", ...payload }),
      );
    } catch {
      // Telemetry must never break the search.
    }
  }

  /**
   * AC-18: the resolver step (legacy resolve or merged decide). A degraded
   * decision or a resolver that fell back is `degraded`; the call's own error
   * class (when the port failed) rides along.
   */
  private recordResolverStep(
    run: SaveRun,
    started: number,
    sample: LlmCallSample | null,
    resolution: SaveConflictResolution,
  ): void {
    const degraded =
      resolution.degradeReason !== undefined ||
      resolution.source === "fallback" ||
      sample?.errorClass !== undefined;
    run.telemetry.record("resolver", started, {
      outcome: degraded ? "degraded" : "ok",
      errorClass: sample?.errorClass,
      llm: sample ?? undefined,
    });
  }

  /**
   * AC-18: emits the `memory_save_resolution` line with the per-step
   * durations, tokens, cost, served model and the reason, plus the tenant/team
   * running cost of the UTC day (process-local). Ids, counts, numbers and
   * closed enums only. Never throws; on any problem the original payload is
   * logged unchanged.
   */
  private emitSaveResolution(
    ctx: MemoryRequestContext,
    run: SaveRun,
    payload: Record<string, unknown>,
  ): void {
    run.logged = true;
    try {
      // Steps the deadline stopped or never let start (D-38).
      if (run.sectorStartedAt !== null && !run.telemetry.has("sector")) {
        // Started and still in flight at an early exit: aborted, cost unknown.
        run.telemetry.record("sector", run.sectorStartedAt, {
          outcome: "aborted",
        });
      }
      if (run.skipped.relations && !run.telemetry.has("relations")) {
        run.telemetry.record("relations", run.telemetry.start(), {
          outcome: "skipped",
        });
      }
      const steps = run.telemetry.steps();
      const totals = buildTotals(steps, run.deadline.elapsedMs());
      const costAggregate = this.costAggregator.record({
        tenantId: ctx.tenantId,
        teamId: ctx.activeTeamId,
        costUsd: totals.costUsd,
      });
      const reason = payload.reason ?? this.outcomeReason(payload);
      this.logSaveResolution({ ...payload, reason, steps, totals, costAggregate });
    } catch {
      this.logSaveResolution(payload);
    }
  }

  /** The closed reason of an outcome that carries none of its own (D-25 extended). */
  private outcomeReason(
    payload: Record<string, unknown>,
  ): MemorySaveResolutionReason {
    switch (payload.action) {
      case "updated":
        return "resolved_update";
      case "superseded":
        return "resolved_supersede";
      case "noop":
        return payload.dedupedAtWrite === true
          ? "twin_deduped"
          : "resolved_noop";
      case "failed":
        return "save_unexpected_error";
      default:
        return "resolved_add";
    }
  }

  private resolverTelemetry(resolution: SaveConflictResolution): {
    action: string;
    source: string;
    confidence: number;
  } {
    return {
      action: resolution.action,
      source: resolution.source,
      confidence: resolution.confidence,
    };
  }

  /**
   * Consults the conflict resolver for the saves that land on the linking
   * band. Skipped entirely when there are no candidates (source: "none").
   * Defensive: the resolver's contract is to never throw, but if it does
   * the save degrades to ADD — it never fails because of the resolver.
   */
  private async resolveConflict(
    dto: SaveMemoryDto,
    similar: SimilarMemory[],
    run: SaveRun,
    call: { sample: LlmCallSample | null },
  ): Promise<SaveConflictResolution> {
    if (similar.length === 0) {
      return { action: "ADD", confidence: 1, source: "none" };
    }
    try {
      return await this.conflictResolver.resolve(
        {
          newTitle: dto.title,
          newContent: dto.content,
          newTags: dto.tags,
          similar,
        },
        {
          // AC-07: the fallback floor/ceiling of the version of the scores.
          ...this.resolverVersionOpts(),
          // The REMAINING deadline and an abort that frees the slot (AC-14).
          timeoutMs: run.deadline.stepTimeoutMs(),
          signal: run.deadline.signal,
          context: run.context,
          onCall: (s) => {
            call.sample = s;
          },
        },
      );
    } catch (err) {
      call.sample = call.sample ?? { errorClass: errorClassOf(err) };
      this.logger.warn(
        `conflict resolver failed, defaulting to ADD: ${describeErrorSafely(err)}`,
      );
      return {
        action: "ADD",
        confidence: 1,
        source: "fallback",
        reason: "conflict resolver error",
      };
    }
  }

  /**
   * ALY-37.6: the merged decision (action + relations in one call). Defensive
   * like resolveConflict: decide() never throws by contract, but if it does
   * the save degrades to ADD with no relations.
   */
  private async decideMerged(
    ctx: MemoryRequestContext,
    dto: SaveMemoryDto,
    similar: SimilarMemory[],
    run: SaveRun,
    call: { sample: LlmCallSample | null },
  ): Promise<{
    resolution: SaveConflictResolution;
    relations: MergedRelation[];
    targetOwned?: boolean;
  }> {
    try {
      const decision = await this.conflictResolver.decide(
        {
          newTitle: dto.title,
          newContent: dto.content,
          newTags: dto.tags,
          similar,
        },
        // Attribution for the limiter/quota: ids only, never memory text.
        {
          context: run.context,
          timeoutMs: run.deadline.stepTimeoutMs(),
          signal: run.deadline.signal,
          onCall: (s) => {
            call.sample = s;
          },
        },
      );
      // A resolver that reports no sample (older seam) still carries the
      // call's usage on its result.
      if (call.sample === null && decision.servedModel !== undefined) {
        call.sample = {
          requestedModel: decision.requestedModel,
          servedModel: decision.servedModel,
          usage: decision.usage,
          costUsd: decision.costUsd,
          finishReason: decision.finishReason,
        };
      }
      return {
        resolution: {
          action: decision.action,
          ...(decision.targetId ? { targetMemoryId: decision.targetId } : {}),
          confidence: decision.confidence,
          source: decision.source,
          ...(decision.degradeReason
            ? { degradeReason: decision.degradeReason }
            : {}),
          ...(decision.targetContentTruncated
            ? { targetContentTruncated: true }
            : {}),
        },
        relations: decision.degradeReason ? [] : decision.relations,
        ...(decision.targetOwned !== undefined
          ? { targetOwned: decision.targetOwned }
          : {}),
      };
    } catch (err) {
      call.sample = call.sample ?? { errorClass: errorClassOf(err) };
      this.logger.warn(
        `merged decision failed, defaulting to ADD: ${describeErrorSafely(err)}`,
      );
      return {
        resolution: {
          action: "ADD",
          confidence: 1,
          source: "fallback",
          degradeReason: "merged_llm_unexpected",
        },
        relations: [],
      };
    }
  }

  /**
   * The saver's placement as the NOOP validation needs it (AC-13), or null
   * when unknown: the classifier timed out, aborted, threw, or answered with
   * its tag-heuristic fallback. An explicit dto.sector is a known placement.
   */
  private async placementFactsForNoop(
    ctx: MemoryRequestContext,
    dto: SaveMemoryDto,
    run: SaveRun,
  ): Promise<{ scope: string; teamId: string | null } | null> {
    let sector: MemorySector | undefined = dto.sector;
    if (!sector) {
      const outcome = await this.joinSector(dto, run);
      if (!outcome?.placementKnown || !outcome.classification) return null;
      sector = outcome.classification.sector;
    }
    const placement = resolveMemoryPlacement({
      sector,
      tags: dto.tags,
      activeTeamId: ctx.activeTeamId,
      teamIds: ctx.teamIds,
    });
    return { scope: placement.scope, teamId: placement.teamId };
  }

  /** Option fragment for the resolver: the version its similarities are in (AC-07). */
  private resolverVersionOpts(): { embeddingVersion?: "v2" } {
    return resolveEmbeddingVersion(this.embeddingsService.activeVersion) === "v2"
      ? { embeddingVersion: "v2" }
      : {};
  }

  private async findSimilarMemories(
    userId: string,
    embeddingVector: string,
    activeTeamId: string | null,
    tenantId: string,
    authorizedTeamIds: readonly string[],
  ): Promise<SimilarMemory[]> {
    // Dedup must see the same personal+team union as the user-facing
    // search — otherwise a save could duplicate a team memory.
    const results = await this.embeddingsRepo.searchSimilarMemories(
      userId,
      tenantId,
      authorizedTeamIds,
      embeddingVector,
      SMART_MEMORY_CONFIG.maxSimilarResults,
      activeThresholds(this.embeddingsService)["smartMemory.link"],
      false,
      activeTeamId,
      null,
      // The vector was embedded with this same version (AC-10, D-04).
      resolveEmbeddingVersion(this.embeddingsService.activeVersion),
    );

    // Authorship for the prompt (AC-09): personal rows are the saver's by
    // construction; a team row is the saver's only when they authored it.
    // Fail safe: when the lookup fails every team row is read-only.
    const teamIds = results.filter((r) => r.scope === "team").map((r) => r.id);
    const ownedTeamIds = new Set<string>();
    const teamOfRow = new Map<string, string | null>();
    if (teamIds.length > 0) {
      try {
        const rows = await this.memoriesRepo.findManyByIdsScoped(
          teamIds,
          userId,
          activeTeamId ? [activeTeamId] : [],
          { tenantId },
        );
        for (const row of rows) {
          if (row.user_id === userId) ownedTeamIds.add(row.id);
          teamOfRow.set(row.id, row.team_id ?? null);
        }
      } catch (err) {
        this.logger.warn(
          `save(): candidate ownership lookup failed, treating team candidates as read-only: ${describeErrorSafely(err)}`,
        );
      }
    }

    return results.map((r) => ({
      id: r.id,
      title: r.title,
      content: r.content,
      similarity: r.similarity,
      // Real length: `content` is only the 500-char snippet (AC-11).
      content_length: r.content_length,
      scope: r.scope,
      owned: r.scope === "team" ? ownedTeamIds.has(r.id) : true,
      // Only a team row whose lookup succeeded carries a team (AC-13: an
      // unknown team can never validate a NOOP).
      ...(r.scope === "team" && teamOfRow.has(r.id)
        ? { teamId: teamOfRow.get(r.id) }
        : {}),
    }));
  }

  private calculatePriorityScore(dto: SaveMemoryDto): number {
    let score = 0.5;
    if (dto.content.length > 500) score += 0.1;
    if (dto.content.length > 1000) score += 0.1;
    if (dto.tags.length >= 3) score += 0.1;
    // Cap at 0.8 — explicit ceiling so future boosts (e.g. graph
    // connectivity in F3) can't silently push scores to 1.0 without a
    // conscious decision here.
    return Math.min(score, 0.8);
  }

  /**
   * Search memories by semantic similarity. Implements the MemPalace-
   * style 2-phase retrieval:
   *
   *   1. Embed the query and run a light vector search that returns
   *      metadata only (no content column) — cheap triage.
   *   2. If `return_content` is true, hydrate the selected rows via
   *      a targeted full-content query.
   *   3. If `enrich_with_graph` is true, batch-fetch 1-hop neighbors
   *      for every hit in a single repo call (anti-N+1) and attach
   *      them under `relatedMemories`.
   *
   * Primary threshold 0.75; falls back to 0.55 on empty. The tag
   * filter runs in the candidate SQL, before the LIMIT (AC-25). On any
   * embedding failure the search degrades to a textual ILIKE over the same
   * visible union, sector and invalidated rules (AC-28).
   *
   * Scope filter (dto.scope): absent = personal + visible teams union,
   * where the visible team set is the active team when one is resolved,
   * otherwise all the caller's teams (ALY-24 BR-01);
   * 'personal' = query with an empty team set (personal-only);
   * 'team' = union + in-memory filter on hit scope — with an empty visible
   * team set there is nothing to match, so it short-circuits to [].
   */
  async search(
    ctx: MemoryRequestContext,
    dto: SearchMemoryDto,
  ): Promise<SearchMemoryResultDto[]> {
    const { userId } = ctx;
    // The candidate SQL always carries the tenant clause (AC-04): a context
    // without a tenant is refused, never searched without the clause.
    const tenantId = ctx.tenantId;
    if (!tenantId) {
      throw new ForbiddenException("memories.forbidden");
    }
    const {
      query,
      limit = 5,
      tags,
      return_content = false,
      enrich_with_graph = false,
    } = dto;
    const sector = dto.sector ?? null;
    const scopeFilter = dto.scope ?? null;

    const teamIds: string[] =
      scopeFilter === "personal" ? [] : visibleTeamIds(ctx);
    if (scopeFilter === "team" && teamIds.length === 0) {
      return [];
    }

    try {
      // AC-24: the query goes through the named query seam (task type chosen
      // by MEMORY_QUERY_TASK_TYPE), never the document path.
      // ALY-37.7: ids-only attribution for the gateway limiter/quota. A
      // limiter overflow or any embedding failure DEGRADES to the textual
      // search below on purpose (AC-28: "search degrades to text-only"); only
      // a save is fail-closed (503/429). Relocation skips such items and the
      // background loops are not request-bound: no change there.
      const embedding = await this.embeddingsService.embedQuery(query, {
        context: { tenantId, userId },
      });
      const embeddingVector =
        this.embeddingsService.formatEmbeddingForPg(embedding);

      // TEMA-2101: when reranking is active, phase 1 retrieves a wider pool
      // (~50) than the client's limit — the reranker needs headroom to
      // reorder before the final cut. Disabled (default), pool == limit,
      // identical to pre-2101 behavior.
      const poolLimit = this.rerankEnabled
        ? Math.max(this.rerankCandidatePoolSize, limit)
        : limit;

      let lightHits = this.hybridSearchEnabled
        ? await this.searchHybrid(
            userId,
            query,
            embeddingVector,
            poolLimit,
            teamIds,
            sector,
            scopeFilter,
            tenantId,
            tags,
          )
        : await this.searchVectorOnly(
            userId,
            embeddingVector,
            poolLimit,
            teamIds,
            sector,
            tenantId,
            tags,
          );

      // The tag filter already ran in SQL, before the LIMIT (AC-25). This
      // pass is defence in depth for the one stream that is not a SQL
      // candidate query: hybrid graph-expansion neighbours (hydrated by id).
      // Same rule as the SQL: any-match, case-insensitive.
      if (tags && tags.length > 0) {
        const wanted = new Set(tags.map((t) => t.toLowerCase()));
        lightHits = lightHits.filter((r) =>
          (r.tags || []).some((tag) => wanted.has(tag.toLowerCase())),
        );
      }

      if (scopeFilter === "team") {
        lightHits = lightHits.filter((r) => r.scope === "team");
      }

      // Phase 2: cross-encoder reranking (TEMA-2101). Needs full text, so it
      // hydrates content for the whole pool up front — reused below for
      // return_content instead of a second hydrate call. RerankerService's
      // own contract never throws; a fallback/skipped result just keeps the
      // phase-1 order, so this can't break the search.
      // Every hit passes through the same shared visibility predicate as
      // hydration (ALY-36 AC-04); the hydrated rows also carry the author
      // for the additive `owned` flag (AC-37).
      let hydrated = new Map<string, MemoryScopedRow>();
      let rerankContentById: Map<string, string> | null = null;
      let finalHits = lightHits;
      if (this.rerankEnabled && lightHits.length > 0) {
        hydrated = await this.hydrateRows(
          userId,
          lightHits.map((h) => h.id),
          teamIds,
          tenantId,
          true,
        );
        lightHits = lightHits.filter((h) => hydrated.has(h.id));
        rerankContentById = new Map(
          Array.from(hydrated, ([id, row]) => [id, row.content ?? ""]),
        );
        const candidates = lightHits.map((h) => ({
          id: h.id,
          text: `${h.title}\n\n${rerankContentById!.get(h.id) ?? ""}`,
        }));
        const rerankStartedAt = Date.now();
        const rerankResult = await this.rerankerService.rerank(
          query,
          candidates,
          limit,
        );
        this.logSearchRerankResolution({
          source: rerankResult.source,
          latencyMs: Date.now() - rerankStartedAt,
          poolSize: lightHits.length,
          topN: limit,
        });
        const hitById = new Map(lightHits.map((h) => [h.id, h]));
        finalHits = rerankResult.items
          .map((item) => {
            const meta = hitById.get(item.id);
            if (!meta) {
              return null;
            }
            // Only "cohere" carries a meaningful score — fallback/skipped
            // items keep the phase-1 similarity (RRF or cosine).
            return rerankResult.source === "cohere"
              ? { ...meta, similarity: item.score }
              : meta;
          })
          .filter((hit): hit is MemoryLightResult => hit !== null);
      } else {
        finalHits = lightHits.slice(0, limit);
        hydrated = await this.hydrateRows(
          userId,
          finalHits.map((h) => h.id),
          teamIds,
          tenantId,
          return_content,
        );
        finalHits = finalHits.filter((h) => hydrated.has(h.id));
      }

      // Phase 2b: hydrate content for the response (on demand). Reuses the
      // rerank-time hydration when available instead of a second query.
      const contentById = new Map<string, string>(
        Array.from(hydrated, ([id, row]) => [id, row.content ?? ""]),
      );

      // Enrichment: batch-fetch neighbors, only for the final top set.
      const relatedByHit = enrich_with_graph
        ? await this.fetchRelated(
            userId,
            finalHits.map((h) => h.id),
            teamIds,
            scopeFilter,
            tenantId,
          )
        : new Map<string, RelatedMemoryHitDto[]>();

      // AC-27: every hit actually returned to the client is recorded in the
      // access queue (synchronous, never awaits the database, never throws).
      this.recordAccess(ctx, teamIds, tenantId, finalHits.map((h) => h.id));

      return finalHits.map((r) => {
        const dto: SearchMemoryResultDto = {
          id: r.id,
          title: r.title,
          tags: r.tags || [],
          similarity: r.similarity,
          priorityScore: r.priority_score,
          sector: r.sector,
          scope: r.scope,
          owned: hydrated.get(r.id)?.user_id === userId,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        };
        if (return_content) {
          dto.content = contentById.get(r.id) ?? "";
        }
        if (enrich_with_graph) {
          dto.relatedMemories = relatedByHit.get(r.id) ?? [];
        }
        return dto;
      });
    } catch (error) {
      this.logger.warn(
        `Semantic memory search failed, falling back to textual search: ${describeErrorSafely(error)}`,
      );

      // AC-28: the text fallback honours the same rules as the semantic path:
      // the shared visible union (own personal + the caller's teams, tenant
      // included), no invalidated rows, the sector filter, and the tag filter
      // case-insensitively. scope=personal passes no teams (like the semantic
      // path); scope=team is also narrowed in SQL, before the limit.
      const textResults = await this.memoriesRepo.list(userId, {
        query,
        limit,
        offset: 0,
        tags: tags && tags.length > 0 ? tags : undefined,
        tagsIgnoreCase: true,
        includeContent: return_content,
        includeTeam: true,
        tenantId,
        teamIds,
        sector: sector ?? undefined,
        scope: scopeFilter ?? undefined,
        // ALY-126 D-04: pinned, so the fallback keeps ranking by priority
        // whatever default the list route uses.
        sort: "priority",
      });

      const scopedResults =
        scopeFilter === "team"
          ? textResults.filter((r) => r.scope === "team")
          : textResults;

      // The textual fallback is also a set of final hits shown to the user.
      this.recordAccess(ctx, teamIds, tenantId, scopedResults.map((r) => r.id));

      return scopedResults.map((r) => {
        const dto: SearchMemoryResultDto = {
          id: r.id,
          title: r.title || "",
          tags: r.tags || [],
          similarity: 0,
          priorityScore: (r as { priority_score?: number }).priority_score ?? 0.5,
          sector: r.sector,
          scope: r.scope,
          owned: (r as { user_id?: string }).user_id === userId,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        };
        if (return_content) {
          dto.content = r.content || "";
        }
        return dto;
      });
    }
  }

  /**
   * Records the hits of a search in the access queue (AC-27). The reader
   * snapshot is exactly the visibility the search used (the flush restricts by
   * it in SQL). Defensive: a queue problem is a lost counter, never a failed search.
   */
  private recordAccess(
    ctx: MemoryRequestContext,
    teamIds: readonly string[],
    tenantId: string,
    ids: string[],
  ): void {
    if (ids.length === 0 || !this.accessQueue) {
      return;
    }
    try {
      this.accessQueue.record({ userId: ctx.userId, tenantId, teamIds }, ids);
    } catch (err) {
      this.logger.warn(`access record failed: ${describeErrorSafely(err)}`);
    }
  }

  /**
   * Vector-only retrieval (pre-TEMA-2098 behavior): primary threshold
   * 0.75, falling back once to 0.55 on empty. Extracted verbatim from
   * search() so both the legacy path and searchHybrid's vector stream
   * share one implementation.
   */
  private async searchVectorOnly(
    userId: string,
    embeddingVector: string,
    limit: number,
    teamIds: readonly string[],
    sector: string | null,
    tenantId: string,
    tags: readonly string[] = [],
  ): Promise<MemoryLightResult[]> {
    const th = activeThresholds(this.embeddingsService);
    // The query vector was embedded with this same version (AC-10, D-04).
    const version = resolveEmbeddingVersion(this.embeddingsService.activeVersion);
    let lightHits = await this.embeddingsRepo.searchMemoriesLight(
      userId,
      embeddingVector,
      limit,
      th["smartMemory.search"],
      false,
      teamIds,
      sector,
      tenantId,
      tags,
      version,
    );

    if (lightHits.length === 0) {
      this.logger.debug(
        `No memories found with threshold ${th["smartMemory.search"]}, retrying with fallback ${th["smartMemory.fallback"]}`,
      );
      lightHits = await this.embeddingsRepo.searchMemoriesLight(
        userId,
        embeddingVector,
        limit,
        th["smartMemory.fallback"],
        false,
        teamIds,
        sector,
        tenantId,
        tags,
        version,
      );
    }

    return lightHits;
  }

  /**
   * TEMA-2098: 3-stream RRF hybrid search (vector + FTS + graph
   * expansion). Degradation is asymmetric by design: a total vector
   * stream failure re-throws so search()'s outer catch still engages
   * the existing textual fallback (vector failing is treated as
   * "something's fundamentally broken"); FTS and graph stream failures
   * degrade in place — search() keeps going with whatever streams
   * succeeded, never breaking the whole search over an enrichment
   * stream going down.
   */
  private async searchHybrid(
    userId: string,
    query: string,
    embeddingVector: string,
    limit: number,
    teamIds: readonly string[],
    sector: string | null,
    scopeFilter: "personal" | "team" | null,
    tenantId: string,
    tags: readonly string[] = [],
  ): Promise<MemoryLightResult[]> {
    const [vectorSettled, ftsSettled] = await Promise.allSettled([
      this.searchVectorOnly(
        userId,
        embeddingVector,
        limit,
        teamIds,
        sector,
        tenantId,
        tags,
      ),
      this.embeddingsRepo.searchMemoriesFts(
        userId,
        query,
        limit,
        false,
        teamIds,
        sector,
        tenantId,
        tags,
      ),
    ]);

    if (vectorSettled.status === "rejected") {
      throw vectorSettled.reason;
    }
    const vectorHits = vectorSettled.value;

    let ftsHits: MemoryLightResult[] = [];
    if (ftsSettled.status === "fulfilled") {
      ftsHits = ftsSettled.value;
    } else {
      this.logger.warn(
        `FTS search stream failed, degrading to vector+graph: ${describeErrorSafely(ftsSettled.reason)}`,
      );
    }

    const metaById = new Map<string, MemoryLightResult>();
    for (const hit of vectorHits) {
      metaById.set(hit.id, hit);
    }
    for (const hit of ftsHits) {
      if (!metaById.has(hit.id)) {
        metaById.set(hit.id, hit);
      }
    }

    const seedIds = Array.from(
      new Set([...vectorHits.map((h) => h.id), ...ftsHits.map((h) => h.id)]),
    );

    let graphStream: RankedStreamItem[] = [];
    try {
      graphStream = await this.buildGraphExpansionStream(
        userId,
        seedIds,
        scopeFilter,
        teamIds,
        sector,
        tenantId,
      );
    } catch (err) {
      this.logger.warn(
        `Graph expansion stream failed, degrading to vector+FTS: ${describeErrorSafely(err)}`,
      );
    }

    const vectorStream: RankedStreamItem[] = vectorHits.map((h) => ({
      id: h.id,
      score: h.similarity,
    }));
    const ftsStream: RankedStreamItem[] = ftsHits.map((h) => ({
      id: h.id,
      score: h.similarity,
    }));

    const fused = reciprocalRankFusion(
      [vectorStream, ftsStream, graphStream],
      { k: this.rrfK, weights: this.rrfWeights },
    ).slice(0, limit);

    // Ids that only surfaced via the graph stream (a genuinely new
    // 1-hop neighbor, not already in the vector/FTS top-N) still need
    // their metadata hydrated before they can be returned.
    const graphOnlyIds = fused
      .map((f) => f.id)
      .filter((id) => !metaById.has(id));
    if (graphOnlyIds.length > 0) {
      const extraMeta = await this.memoriesRepo.findManyByIdsScoped(
        graphOnlyIds,
        userId,
        teamIds,
        { tenantId },
      );
      for (const row of extraMeta as Array<{
        id: string;
        title: string | null;
        tags: string[] | null;
        priority_score: number;
        sector: string;
        scope: string;
        created_at: Date;
        updated_at: Date;
      }>) {
        metaById.set(row.id, {
          id: row.id,
          title: row.title ?? "Untitled",
          tags: row.tags ?? [],
          priority_score: row.priority_score,
          similarity: 0,
          sector: row.sector,
          scope: row.scope,
          created_at: row.created_at,
          updated_at: row.updated_at,
        });
      }
    }

    return fused
      .map((f) => {
        const meta = metaById.get(f.id);
        if (!meta) {
          return null;
        }
        // RRF score replaces the raw per-stream similarity — see
        // SearchMemoryResultDto.similarity JSDoc for the semantic note.
        return { ...meta, similarity: f.rrfScore };
      })
      .filter((hit): hit is MemoryLightResult => hit !== null);
  }

  /**
   * Phase-2 hydration: pulls full content for the specific hit ids in
   * one scoped query and returns a lookup map keyed by id. Uses
   * findManyByIdsScoped with the same effective team set as the
   * candidate query (ALY-24 BR-02/D-02), so a teammate's team memory in
   * the visible set is hydrated and nothing outside the rule is.
   * list() was the wrong primitive because it orders by
   * recency/access_count and post-filtering could drop rows.
   */
  private async hydrateRows(
    userId: string,
    ids: string[],
    teamIds: readonly string[],
    tenantId: string | null,
    includeContent: boolean,
  ): Promise<Map<string, MemoryScopedRow>> {
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await this.memoriesRepo.findManyByIdsScoped(
      ids,
      userId,
      teamIds,
      { includeContent, tenantId },
    );
    return new Map(rows.map((r) => [r.id, r]));
  }

  /**
   * Enrichment helper: single batch call to
   * MemoryRelationsRepository.findNeighborsForMemories, then grouped
   * per hit id. Keeps the graph_depth clamp at 1 — see SearchMemoryDto.
   *
   * Since ALY-36.5 findNeighborsForMemories applies the shared team
   * visibility predicate to hits and peers. Peers are still re-checked
   * against BR-02 (ALY-24 D-16) with one scoped query over the same
   * effective team set; scope=team keeps only team peers.
   */
  private async fetchRelated(
    userId: string,
    hitIds: string[],
    teamIds: readonly string[],
    scopeFilter: "personal" | "team" | null,
    tenantId: string | null,
  ): Promise<Map<string, RelatedMemoryHitDto[]>> {
    const grouped = new Map<string, RelatedMemoryHitDto[]>();
    if (hitIds.length === 0) {
      return grouped;
    }
    const neighbours = await this.memoryRelationsRepo.findNeighborsForMemories(
      hitIds,
      { userId, tenantId, teamIds },
    );
    if (neighbours.length === 0) {
      return grouped;
    }
    const peerIds = Array.from(new Set(neighbours.map((r) => r.peer_id)));
    const allowedPeers = await this.memoriesRepo.findManyByIdsScoped(
      peerIds,
      userId,
      teamIds,
      { tenantId },
    );
    const allowedPeerIds = new Set(
      allowedPeers
        .filter((p) => scopeFilter !== "team" || p.scope === "team")
        .map((p) => p.id),
    );
    const rows = neighbours.filter((r) => allowedPeerIds.has(r.peer_id));
    for (const row of rows) {
      const bucket = grouped.get(row.hit_id) ?? [];
      bucket.push(this.toRelatedMemoryDto(row));
      grouped.set(row.hit_id, bucket);
    }
    return grouped;
  }

  /**
   * Graph-expansion RRF stream (TEMA-2097, part of TEMA-2024 hybrid
   * search): expands the union of top hits from the vector+FTS streams
   * by 1-hop via the existing findNeighborsForMemories, ranked by edge
   * strength descending. A peer reached via multiple seeds/edges keeps
   * its max strength.
   *
   * Since ALY-36.5 findNeighborsForMemories applies the shared team
   * visibility predicate to hits and peers, but it knows nothing about
   * the search's scope filter or sector, so a peer that is the caller's
   * own out-of-scope memory could otherwise leak into a team-scoped
   * search — this method re-checks scope/sector against the same
   * criteria the rest of search() uses before a candidate is allowed
   * into the fused stream.
   */
  private async buildGraphExpansionStream(
    userId: string,
    seedIds: string[],
    scopeFilter: "personal" | "team" | null,
    teamIds: readonly string[],
    sector: string | null,
    tenantId: string | null,
  ): Promise<RankedStreamItem[]> {
    if (seedIds.length === 0) {
      return [];
    }

    const rows = await this.memoryRelationsRepo.findNeighborsForMemories(
      seedIds,
      { userId, tenantId, teamIds },
    );
    if (rows.length === 0) {
      return [];
    }

    const maxStrengthByPeerId = new Map<string, number>();
    for (const row of rows) {
      const current = maxStrengthByPeerId.get(row.peer_id);
      if (current === undefined || row.strength > current) {
        maxStrengthByPeerId.set(row.peer_id, row.strength);
      }
    }

    const peerIds = Array.from(maxStrengthByPeerId.keys());
    const peerMetaRows = await this.memoriesRepo.findManyByIdsScoped(
      peerIds,
      userId,
      teamIds,
      { tenantId },
    );
    const peerMetaById = new Map(
      peerMetaRows.map((r) => [
        r.id,
        r as { scope: string; sector: string; team_id: string | null },
      ]),
    );

    const inScope = (peerId: string): boolean => {
      const meta = peerMetaById.get(peerId);
      if (!meta) {
        return false;
      }
      const matchesUnion =
        meta.scope === "personal" ||
        (meta.scope === "team" &&
          meta.team_id !== null &&
          teamIds.includes(meta.team_id));
      if (!matchesUnion) {
        return false;
      }
      if (scopeFilter === "team" && meta.scope !== "team") {
        return false;
      }
      if (sector !== null && meta.sector !== sector) {
        return false;
      }
      return true;
    };

    return Array.from(maxStrengthByPeerId.entries())
      .filter(([peerId]) => inScope(peerId))
      .sort((a, b) => b[1] - a[1])
      .map(([peerId, strength]) => ({ id: peerId, score: strength }));
  }

  private toRelatedMemoryDto(row: BatchNeighborRaw): RelatedMemoryHitDto {
    return {
      id: row.peer_id,
      title: row.peer_title,
      relationType: row.relation_type,
      direction: row.direction,
      strength: row.strength,
    };
  }
}
