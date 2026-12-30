import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../../database/prisma.service.js";
import { MemoriesRepository } from "./infrastructure/memories.repository.js";
import { MemoriesService } from "./memories.service.js";
import { MemoryRelationsRepository } from "./infrastructure/memory-relations.repository.js";
import {
  EmbeddingsRepository,
  buildMemoryEmbeddingText,
} from "../embeddings/infrastructure/embeddings.repository.js";
import { EmbeddingsService } from "../embeddings/embeddings.service.js";
import { SectorClassifierService } from "./sector-classifier.service.js";
import {
  ConflictResolution,
  ConflictResolverService,
} from "./conflict-resolver.service.js";
import { Candidate } from "./domain/candidate.js";
import { describeErrorSafely } from "./domain/safe-error.js";
import type { MemorySaveResolutionReason } from "./domain/save-resolution-reasons.js";
import { RELOCATION_MAX_ITEMS } from "./domain/limits.js";
import { MemoryApplyPath, type EmbedBudget } from "./smart-memory.service.js";
import {
  resolveEmbeddingVersion,
  thresholdsFor,
} from "../embeddings/embedding-thresholds.js";
import type { EmbeddingCallContext } from "../llm/ports/embedding.port.js";
import type { MemoryRelationType } from "./dto/save-memory.dto.js";
import { MemorySector, deriveScopeFromSector } from "./sector-heuristics.js";
import { MemoryRequestContext, visibleTeamIds } from "./memory-request-context.js";
import {
  ApplyRelocationItemDto,
  ApplyRelocationResultDto,
  RelocationCandidateDto,
} from "./dto/relocation.dto.js";

const CANDIDATE_PREVIEW_CHARS = 280;

const RELOCATION_MAX_CANDIDATES = 10;

/**
 * Backs the opt-in, one-time personal->team relocation flow (TEMA-2023).
 * Two responsibilities:
 *   - listCandidates(): surfaces personal/knowledge memories (the F1
 *     backfill shape) with a non-persisted sector/scope suggestion
 *     (TEMA-2071/2072).
 *   - applyRelocations(): the user's approved batch (<= RELOCATION_MAX_ITEMS),
 *     each item resolved by ConflictResolverService against the *destination
 *     team's* existing memories and then applied through the SAME seam the
 *     save path uses (MemoryApplyPath, ALY-36.21 / AC-29): NOOP ownership and
 *     identity (AC-07/AC-19), contained check (AC-35), locked UPDATE merge,
 *     guarded SUPERSEDE. Only the "ADD" differs: the caller's own personal row
 *     is moved in place (relocateToTeam) instead of inserting a new one.
 */
/**
 * ALY-37: ids-only context of every LLM and embedding call a
 * relocation makes, so the spend and limiter bucket is the caller's tenant.
 */
function actorContext(ctx: MemoryRequestContext): EmbeddingCallContext {
  return { tenantId: ctx.tenantId, userId: ctx.userId };
}

/**
 * Embedding calls of a relocation can wait: when the tenant embeddings cap is
 * enforced (ALY-223.5) the item is deferred ("try again later"), not a 429.
 */
function embeddingContext(ctx: MemoryRequestContext): EmbeddingCallContext {
  return { ...actorContext(ctx), background: true, caller: "relocation" };
}

/** Same context for the apply path's embeddings; never deadline-driven (s1 behaviour). */
function embedBudgetFor(ctx: MemoryRequestContext): () => EmbedBudget {
  return () => ({
    options: { context: embeddingContext(ctx) },
    deadlineDriven: false,
  });
}

@Injectable()
export class RelocationService {
  private readonly logger = new Logger(RelocationService.name);
  private readonly apply: MemoryApplyPath;

  constructor(
    private readonly prisma: PrismaService,
    private readonly memoriesRepo: MemoriesRepository,
    private readonly memoryRelationsRepo: MemoryRelationsRepository,
    private readonly embeddingsRepo: EmbeddingsRepository,
    private readonly embeddingsService: EmbeddingsService,
    private readonly sectorClassifier: SectorClassifierService,
    private readonly conflictResolver: ConflictResolverService,
    private readonly memoriesService: MemoriesService,
  ) {
    this.apply = new MemoryApplyPath({
      prisma: this.prisma,
      memoriesRepo: this.memoriesRepo,
      memoryRelationsRepo: this.memoryRelationsRepo,
      embeddingsService: this.embeddingsService,
      embeddingsRepo: this.embeddingsRepo,
      logger: this.logger,
      label: "relocation",
      mode: "relocation",
    });
  }

  async listCandidates(
    ctx: MemoryRequestContext,
    options: { limit: number; offset: number },
  ): Promise<{ candidates: RelocationCandidateDto[]; total: number; alreadyPrompted: boolean }> {
    const [{ candidates, total }, user] = await Promise.all([
      this.memoriesRepo.listRelocationCandidates(ctx.userId, ctx.tenantId, options),
      this.prisma.user.findUnique({
        where: { id: ctx.userId },
        select: { memory_relocation_prompted_at: true },
      }),
    ]);
    const alreadyPrompted = user?.memory_relocation_prompted_at != null;

    const hasUsableTeam = ctx.activeTeamId !== null && ctx.teamIds.includes(ctx.activeTeamId);

    const dtos = await Promise.all(
      candidates.map(async (candidate) => {
        const classification = await this.sectorClassifier.classifySector(
          {
            title: candidate.title ?? "",
            content: candidate.content,
            tags: candidate.tags,
          },
          { context: actorContext(ctx) },
        );
        const suggestedScope =
          deriveScopeFromSector(classification.sector) === "team" && hasUsableTeam
            ? "team"
            : "personal";

        const dto: RelocationCandidateDto = {
          id: candidate.id,
          title: candidate.title ?? "",
          contentPreview: candidate.content.slice(0, CANDIDATE_PREVIEW_CHARS),
          tags: candidate.tags,
          suggestedSector: classification.sector,
          suggestedScope,
          confidence: classification.confidence,
          source: classification.source,
          createdAt: candidate.created_at.toISOString(),
          updatedAt: candidate.updated_at.toISOString(),
        };
        return dto;
      }),
    );

    return { candidates: dtos, total, alreadyPrompted };
  }

  async applyRelocations(
    ctx: MemoryRequestContext,
    items: ApplyRelocationItemDto[],
  ): Promise<ApplyRelocationResultDto[]> {
    // The DTO answers 400 first; this keeps the cap for any other caller (AC-29).
    if (items.length > RELOCATION_MAX_ITEMS) {
      throw new BadRequestException("memories.relocation_too_many_items");
    }
    // Authorize the whole batch before any work (ALY-36 AC-03): one memory
    // the caller can see but did not author fails the request with 403, one
    // they cannot see with 404. All-or-nothing: no item is relocated first.
    const scope = {
      userId: ctx.userId,
      tenantId: ctx.tenantId ?? null,
      teamIds: visibleTeamIds(ctx),
    };
    for (const item of items) {
      // Own row, possibly archived or already relocated: applyOne skips it
      // per item, as before. Anything else is decided by requireOwned.
      const own = await this.memoriesRepo.getOwned(ctx.userId, ctx.tenantId, item.memoryId, {
        includeArchived: true,
      });
      if (own) continue;
      await this.memoriesService.requireOwned(scope, item.memoryId);
    }

    const results: ApplyRelocationResultDto[] = [];
    // Sequential on purpose: each relocation re-checks conflicts against
    // the team scope, so a duplicate submitted twice in the same batch
    // must see the first relocation's write before it decides.
    // One unexpected failure (DB, search, a bug) must not turn the response
    // into a 5xx after earlier items committed: that item is reported as
    // skipped with a fixed reason and the error class only is logged. The
    // authorization pre-check above stays outside this catch.
    for (const item of items) {
      try {
        results.push(await this.applyOne(ctx, item));
      } catch (err) {
        this.logger.warn(
          `relocation: item ${item.memoryId} failed, reported as skipped: ${describeErrorSafely(err)}`,
        );
        results.push({
          memoryId: item.memoryId,
          action: "skipped",
          reason: "could not process this one, try again later",
        });
      }
    }

    await this.markOneTimePromptDone(ctx.userId);
    return results;
  }

  async dismiss(ctx: MemoryRequestContext): Promise<void> {
    await this.markOneTimePromptDone(ctx.userId);
  }

  /**
   * Fields of the relocated row: `teamId` comes from the item (default: the
   * caller's active team, which must be one of the caller's teams); `sector`
   * comes from the item. Only an item WITHOUT a sector asks the classifier
   * (full content, max 3 calls in flight process-wide), and the tag heuristic
   * inside the classifier is the last resort. Nothing is hardcoded.
   */
  private async resolveSector(
    ctx: MemoryRequestContext,
    item: ApplyRelocationItemDto,
    source: { title: string; content: string; tags: string[] },
  ): Promise<MemorySector> {
    if (item.sector) return item.sector;
    const classification = await this.sectorClassifier.classifySector(source, {
      context: actorContext(ctx),
    });
    return classification.sector;
  }

  private async applyOne(
    ctx: MemoryRequestContext,
    item: ApplyRelocationItemDto,
  ): Promise<ApplyRelocationResultDto> {
    const teamId = item.teamId ?? ctx.activeTeamId ?? undefined;
    if (!teamId || !ctx.teamIds.includes(teamId)) {
      return {
        memoryId: item.memoryId,
        action: "skipped",
        reason: "no usable destination team",
      };
    }

    // The caller's OWN row, with its FULL content (never the 500-char view).
    const existing = await this.memoriesRepo.getOwned(ctx.userId, ctx.tenantId, item.memoryId, { withContent: true });
    if (!existing || existing.scope !== "personal") {
      return {
        memoryId: item.memoryId,
        action: "skipped",
        reason: "candidate not found or already relocated",
      };
    }

    const content = (existing as { content?: string }).content ?? "";
    const subject = {
      title: existing.title ?? "",
      content,
      tags: existing.tags ?? [],
    };

    // AC-15 spirit: the provider call comes before any write or lock. One
    // item's embedding failure is reported for that item only (no row is
    // touched, no 503 for the batch); the response shape is unchanged.
    // ALY-38.5 (AC-10, D-04): the candidate search reads the active version's
    // column, so the subject is embedded with that version (document space).
    // v1 keeps the exact legacy call (no version key).
    const activeVersion = resolveEmbeddingVersion(this.embeddingsService.activeVersion);
    let embeddingVector: string;
    try {
      const embedding = await this.embeddingsService.generateDocumentEmbedding(
        buildMemoryEmbeddingText(subject.title, content),
        activeVersion === "v2"
          ? { context: embeddingContext(ctx), version: "v2" }
          : { context: embeddingContext(ctx) },
      );
      embeddingVector = this.embeddingsService.formatEmbeddingForPg(embedding);
    } catch (err) {
      this.logger.warn(
        `relocation: embedding failed for ${item.memoryId}, item skipped: ${describeErrorSafely(err)}`,
      );
      return {
        memoryId: item.memoryId,
        action: "skipped",
        reason: "embedding unavailable, try again later",
      };
    }

    const similarRaw = await this.embeddingsRepo.searchSimilarInTeam(
      ctx.tenantId,
      ctx.teamIds,
      teamId,
      embeddingVector,
      item.memoryId,
      RELOCATION_MAX_CANDIDATES,
      // Same linking band smart-memory uses for save() conflict detection,
      // read per embedding version (AC-07).
      thresholdsFor(activeVersion)["smartMemory.link"],
      // Explicit: the version the subject was embedded with above.
      activeVersion,
    );
    // Authorship for the prompt (AC-09). Destination-team rows are the
    // caller's only when they authored them; fail safe to read-only.
    const ownedIds = new Set<string>();
    if (similarRaw.length > 0) {
      try {
        const rows = await this.memoriesRepo.findManyByIdsScoped(
          similarRaw.map((r) => r.id),
          ctx.userId,
          [teamId],
          { tenantId: ctx.tenantId },
        );
        for (const row of rows) {
          if (row.user_id === ctx.userId) ownedIds.add(row.id);
        }
      } catch (err) {
        this.logger.warn(
          `relocation: candidate ownership lookup failed, treating candidates as read-only: ${describeErrorSafely(err)}`,
        );
      }
    }
    const similar: Array<Candidate & { scope?: string; owned?: boolean }> = similarRaw.map((r) => ({
      id: r.id,
      title: r.title,
      content: r.content,
      similarity: r.similarity,
      // Real length: `content` is only the 500-char snippet (AC-11).
      content_length: r.content_length,
      scope: r.scope,
      owned: ownedIds.has(r.id),
    }));

    // AC-35 (shared with save): BEFORE the resolver and without the LLM, an
    // OWN team candidate that already holds this text makes the item a noop.
    const contained = await this.apply.findContainedOwnCandidate(ctx.userId, ctx.tenantId, subject, similar);
    if (contained) {
      this.logger.log(`relocation: noop — ${item.memoryId} already contained in ${contained.id}`);
      await this.repairTargetSafely(ctx, contained.id);
      await this.invalidateSource(ctx, item.memoryId, contained.id);
      return {
        memoryId: item.memoryId,
        action: "noop",
        reason: "Already captured by an existing team memory",
        targetMemoryId: contained.id,
      };
    }

    const resolution: ConflictResolution =
      similar.length === 0
        ? { action: "ADD", confidence: 1, source: "fallback", reason: "no similar team memories" }
        : await this.resolveConflictSafely(ctx, subject.title, content, subject.tags, similar);

    const sector = await this.resolveSector(ctx, item, subject);
    const placement = { sector, teamId };

    // Every mutation below acts only on memories the caller authored
    // (ALY-36.9, AC-07): toward anyone else's team memory the item is
    // relocated as a NEW placement (ADD) with at most an allowlisted relation.
    const targetId = resolution.targetMemoryId;
    switch (resolution.action) {
      case "NOOP": {
        const decision = await this.apply.decideNoop(ctx.userId, ctx.tenantId, resolution, similar, content);
        if (decision.kind === "noop") {
          await this.repairTargetSafely(ctx, decision.target.id);
          await this.invalidateSource(ctx, item.memoryId, decision.target.id);
          return {
            memoryId: item.memoryId,
            action: "noop",
            // AC-32/D-03: FIXED string; the model's free-text reason is not returned.
            reason: "Already captured by an existing team memory",
            targetMemoryId: decision.target.id,
          };
        }
        if (decision.reason && targetId) {
          return this.addWithLink(ctx, item, placement, targetId, "similar", 1, decision.reason);
        }
        return this.applyAdd(ctx, item, placement);
      }
      case "UPDATE": {
        if (!targetId) return this.applyAdd(ctx, item, placement);
        return this.applyUpdate(ctx, item, placement, subject, resolution, targetId, similar);
      }
      case "SUPERSEDE": {
        const target = similar.find((m) => m.id === targetId);
        if (!target) return this.applyAdd(ctx, item, placement);
        return this.applySupersede(ctx, item, placement, target, resolution.confidence);
      }
      case "ADD":
      default:
        return this.applyAdd(ctx, item, placement);
    }
  }

  private async resolveConflictSafely(
    ctx: MemoryRequestContext,
    title: string,
    content: string,
    tags: string[],
    similar: Candidate[],
  ): Promise<ConflictResolution> {
    try {
      return await this.conflictResolver.resolve(
        {
          newTitle: title,
          newContent: content,
          newTags: tags,
          similar,
        },
        {
          context: actorContext(ctx),
          ...(this.embeddingsService.activeVersion === "v2"
            ? { embeddingVersion: "v2" as const }
            : {}),
        },
      );
    } catch (err) {
      this.logger.warn(
        `conflict resolver failed during relocation, defaulting to ADD: ${describeErrorSafely(err)}`,
      );
      return { action: "ADD", confidence: 1, source: "fallback", reason: "conflict resolver error" };
    }
  }

  /** ADD: the caller's own personal row moves in place, keeping the item's sector and team. */
  private async applyAdd(
    ctx: MemoryRequestContext,
    item: ApplyRelocationItemDto,
    placement: { sector: MemorySector; teamId: string },
  ): Promise<ApplyRelocationResultDto> {
    const relocated = await this.memoriesRepo.relocateToTeam(ctx.userId, ctx.tenantId, item.memoryId, {
      sector: placement.sector,
      teamId: placement.teamId,
      pinned: placement.sector === "preferences",
    });
    if (!relocated) {
      return {
        memoryId: item.memoryId,
        action: "skipped",
        reason: "already relocated or no longer owned by the caller",
      };
    }
    return {
      memoryId: item.memoryId,
      action: "relocated",
      reason: `Moved to team scope under sector "${placement.sector}"`,
    };
  }

  /**
   * ADD for a decision that named a target the caller cannot (or may not)
   * mutate: the item is relocated and, best effort, linked to the target with
   * an allowlisted type (`similar`/`contradicts`, D-13). The reason is logged
   * as an enum only.
   */
  private async addWithLink(
    ctx: MemoryRequestContext,
    item: ApplyRelocationItemDto,
    placement: { sector: MemorySector; teamId: string },
    targetId: string,
    relationType: MemoryRelationType,
    strength: number,
    reason: MemorySaveResolutionReason,
  ): Promise<ApplyRelocationResultDto> {
    this.logger.warn(
      `relocation: ${item.memoryId} degraded to ADD (reason=${reason}, target=${targetId})`,
    );
    const result = await this.applyAdd(ctx, item, placement);
    if (result.action === "relocated") {
      try {
        await this.memoryRelationsRepo.createMany(ctx.userId, ctx.tenantId, [
          {
            source_id: item.memoryId,
            target_id: targetId,
            relation_type: relationType,
            strength,
            created_by: "system:relocation-conflict-resolver",
          },
        ]);
      } catch (err) {
        this.logger.warn(
          `relocation: linking ${item.memoryId} -> ${targetId} failed: ${describeErrorSafely(err)}`,
        );
      }
    }
    return result;
  }

  /**
   * UPDATE through the shared locked merge (MemoryApplyPath.applyAggregatedUpdate,
   * relocation mode): the server appends the relocated FULL text to the team
   * target in a dated section (the model authors no text, the title is kept)
   * inside the actor-guarded lock of ALY-36.8; the vector is stored NULL and
   * repaired after the commit (a repair failure is logged, the item stays
   * merged). contained -> noop; over_cap / not_found / lock_timeout -> ADD.
   * On success the personal source is invalidated (its content lives on the
   * target).
   */
  private async applyUpdate(
    ctx: MemoryRequestContext,
    item: ApplyRelocationItemDto,
    placement: { sector: MemorySector; teamId: string },
    subject: { title: string; content: string; tags: string[] },
    resolution: ConflictResolution,
    targetId: string,
    similar: Array<Candidate & { scope?: string; owned?: boolean }>,
  ): Promise<ApplyRelocationResultDto> {
    const outcome = await this.apply.applyAggregatedUpdate(
      ctx,
      subject,
      resolution,
      similar.find((m) => m.id === targetId)?.similarity ?? 0,
      { embedding: embedBudgetFor(ctx) },
    );
    if (outcome.kind === "degrade") {
      return this.addWithLink(
        ctx,
        item,
        placement,
        targetId,
        "similar",
        resolution.confidence,
        outcome.reason ?? "target_not_owned",
      );
    }
    await this.invalidateSource(ctx, item.memoryId, targetId);
    if (outcome.kind === "noop") {
      return {
        memoryId: item.memoryId,
        action: "noop",
        reason: "Already captured by an existing team memory",
        targetMemoryId: targetId,
      };
    }
    return {
      memoryId: item.memoryId,
      action: "merged",
      // AC-32: fixed string, never the model's free-text reason.
      reason: "Merged into an existing team memory (non-destructive)",
      targetMemoryId: targetId,
    };
  }

  /**
   * SUPERSEDE: the item is relocated, then the shared persistSupersede runs
   * ONE transaction with the actor-guarded invalidation of the target. Only
   * when it affects exactly one row (the caller authored the target) is a
   * `supersedes` edge written; otherwise the target is left untouched and the
   * intent is written as an allowlisted `contradicts` edge (D-13, AC-07).
   */
  private async applySupersede(
    ctx: MemoryRequestContext,
    item: ApplyRelocationItemDto,
    placement: { sector: MemorySector; teamId: string },
    target: Candidate,
    strength: number,
  ): Promise<ApplyRelocationResultDto> {
    const relocated = await this.applyAdd(ctx, item, placement);
    if (relocated.action !== "relocated") {
      return relocated;
    }

    let invalidated = false;
    try {
      const outcome = await this.apply.persistSupersede(
        ctx.userId,
        ctx.tenantId,
        item.memoryId,
        target,
        strength,
        "system:relocation-conflict-resolver",
      );
      invalidated = outcome.invalidated;
    } catch (err) {
      this.logger.warn(
        `persistSupersede failed during relocation for ${item.memoryId} -> ${target.id}, memory relocated but not linked: ${describeErrorSafely(err)}`,
      );
      return {
        memoryId: item.memoryId,
        action: "relocated",
        reason: "Moved to team scope (supersede link failed, degraded)",
        targetMemoryId: target.id,
      };
    }

    if (!invalidated) {
      return {
        memoryId: item.memoryId,
        action: "relocated",
        reason: "Moved to team scope (the team memory is not yours to supersede, linked as contradicting)",
        targetMemoryId: target.id,
      };
    }

    return {
      memoryId: item.memoryId,
      action: "superseded",
      reason: "Relocated and marked as the successor of an outdated team memory",
      targetMemoryId: target.id,
    };
  }

  /**
   * D-21 as in save: a noop that relies on the caller's OWN team row must not
   * leave it without a vector. Through the shared path; any failure is logged
   * by error class and never fails the item.
   */
  private async repairTargetSafely(ctx: MemoryRequestContext, targetId: string): Promise<void> {
    try {
      await this.apply.repairOwnTargetIfMissing(ctx.userId, ctx.tenantId, targetId, embedBudgetFor(ctx));
    } catch (err) {
      this.logger.warn(
        `relocation: vector repair check failed for ${targetId}: ${describeErrorSafely(err)}`,
      );
    }
  }

  /**
   * The relocated personal source is invalidated once its content lives on
   * the team target. The guarded write returns a COUNT; anything other than
   * exactly 1 (already invalidated, archived, not the caller's) is logged by
   * ids and count only (hand-off from ALY-36.9).
   */
  private async invalidateSource(
    ctx: MemoryRequestContext,
    memoryId: string,
    invalidatedBy: string,
  ): Promise<void> {
    try {
      let affected: number | undefined;
      await this.prisma.$transaction(async (tx) => {
        affected = await this.memoriesRepo.invalidate(tx, ctx.userId, ctx.tenantId, memoryId, invalidatedBy);
      });
      if (affected !== 1) {
        this.logger.warn(
          `relocation: invalidating source ${memoryId} (by ${invalidatedBy}) affected count=${String(affected)}, expected 1`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `invalidating relocated source ${memoryId} failed: ${describeErrorSafely(err)}`,
      );
    }
  }

  private async markOneTimePromptDone(userId: string): Promise<void> {
    try {
      await this.prisma.user.update({
        where: { id: userId },
        data: { memory_relocation_prompted_at: new Date() },
      });
    } catch (err) {
      this.logger.warn(
        `failed to set the one-time relocation marker for ${userId}: ${describeErrorSafely(err)}`,
      );
    }
  }
}
