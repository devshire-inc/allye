import { Injectable } from "@nestjs/common";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { PrismaService } from "../../../database/prisma.service.js";
import { KbEmbeddingStateRepository } from "./infrastructure/kb-embedding-state.repository.js";
import type { KbEmbeddingStateRow } from "./infrastructure/kb-embedding-state.repository.js";

/** Consecutive embed-step results of the same new model that confirm a model change (ALY-48 AC-08, D-112). */
export const KB_MODEL_CHANGE_CONFIRMATIONS = 3;
/** The confirming transaction only touches the single state row: short. */
const STATE_TX_TIMEOUT_MS = 10_000;

/** Model and dimensions of an embed-step result already validated by `EmbedStep.classify` (768, usable vector). */
export interface ObservedEmbedding {
  model: string;
  dimensions: number;
}

/**
 * current: the result is of the persisted model (store it); `state` is the row after any reset.
 * candidate: another model, counted, not confirmed yet (never stored).
 * confirmed: the third consecutive result of the same new model was persisted (this result is not
 *   stored either; the caller makes the set-based marking sweep due, and the next tick stores it).
 * missing: no state row, nothing counted.
 */
export type ModelObservation =
  | { kind: "current" | "candidate" | "confirmed"; state: KbEmbeddingStateRow }
  | { kind: "missing" };

/**
 * Any database error of the detector (lock timeout 55P03, statement timeout 57014, deadlock 40P01,
 * P2028, connection): tagged apart from page failures, so the embed step treats it as "model state
 * busy" (the page stays dirty, no attempt, the tick stops).
 */
export class KbModelStateError extends Error {
  constructor(readonly original: unknown) {
    super("kb embedding state unavailable");
  }

  get code(): string {
    const code = (this.original as { code?: unknown } | null)?.code;
    return typeof code === "string" ? code : "KB_EMBED_MODEL_STATE_BUSY";
  }
}

const sameModel = (a: ObservedEmbedding, model: string | null, dimensions: number | null) =>
  a.model === model && a.dimensions === dimensions;

/**
 * Model-change detector of kb (ALY-48 AC-08, D-112, D-114, contract C8). Only the embed step calls it,
 * through `EmbedStep.classify` (query embeddings never reach it: search only reads the state).
 *
 * Per result:
 * - of the persisted model, no candidate in the caller's snapshot: no database call at all;
 * - otherwise ONE short transaction that locks ONLY the single `kb_embedding_state` row (`FOR UPDATE`)
 *   and decides on the LOCKED row: a match resets the candidate (only if one is set); the same
 *   candidate increments its count; another model restarts the candidate at 1; the third consecutive
 *   result of the same new model persists model/dimensions, resets the candidate and sets
 *   `changed_at`. Nothing else runs in that transaction: the marking of the pages with
 *   chunks of another model is the bounded, batched marking sweep the caller makes due (under the
 *   sweeper lock, like the startup sweep).
 *
 * "Under the sweeper lock" (spec, C8) is realized as this row lock for the decision: the sweeper's
 * advisory lock is held only while a batch is selected or marked (the embed step runs after it is
 * released), so the row lock is what serializes the decision across instances and restarts. A second
 * instance that reaches the third result after the first one persisted the model sees the new model on
 * the locked row (`current`): the model is persisted once per confirmed change, and the marking it
 * triggers is idempotent (only `index_dirty_at IS NULL` pages).
 *
 * Lock order: this transaction holds only the state row. The embed step's write transaction takes
 * page -> tenant settings FOR SHARE -> state FOR SHARE -> chunks, so no cycle exists.
 */
@Injectable()
export class KbModelChangeDetector {
  constructor(
    private readonly prisma: PrismaService,
    private readonly state: KbEmbeddingStateRepository,
  ) {}

  /** Throws `KbModelStateError` on any database error. */
  async observe(known: KbEmbeddingStateRow, result: ObservedEmbedding): Promise<ModelObservation> {
    if (sameModel(result, known.model, known.dimensions) && known.candidateCount === 0 && known.candidateModel === null) {
      return { kind: "current", state: known };
    }
    let out: ModelObservation;
    try {
      out = await this.prisma.$transaction((tx) => this.decide(tx, result), { timeout: STATE_TX_TIMEOUT_MS });
    } catch (error) {
      throw new KbModelStateError(error);
    }
    this.report(out, result);
    return out;
  }

  private async decide(tx: Parameters<KbEmbeddingStateRepository["lockForChange"]>[0], result: ObservedEmbedding): Promise<ModelObservation> {
    const row = await this.state.lockForChange(tx);
    if (!row) return { kind: "missing" };
    if (sameModel(result, row.model, row.dimensions)) {
      if (row.candidateCount === 0 && row.candidateModel === null) return { kind: "current", state: row };
      await this.state.writeCandidate(tx, null, 0);
      return { kind: "current", state: { ...row, candidateModel: null, candidateDimensions: null, candidateCount: 0 } };
    }
    const count = sameModel(result, row.candidateModel, row.candidateDimensions) ? row.candidateCount + 1 : 1;
    const target = { model: result.model, dimensions: result.dimensions };
    if (count < KB_MODEL_CHANGE_CONFIRMATIONS) {
      await this.state.writeCandidate(tx, target, count);
      return { kind: "candidate", state: { ...row, candidateModel: target.model, candidateDimensions: target.dimensions, candidateCount: count } };
    }
    await this.state.persistModel(tx, target);
    return { kind: "confirmed", state: { ...target, candidateModel: null, candidateDimensions: null, candidateCount: 0 } };
  }

  /** Counts and codes only (model names are configuration, not content). */
  private report(out: ModelObservation, result: ObservedEmbedding): void {
    try {
      if (out.kind === "candidate") {
        LoggerService.logWarn("kb embedding model candidate", {
          service: "KbModelChangeDetector",
          method: "observe",
          data: { code: "KB_EMBED_MODEL_CANDIDATE", candidate_model: result.model, candidate_count: out.state.candidateCount },
        });
      } else if (out.kind === "confirmed") {
        LoggerService.logWarn("kb embedding model change confirmed; the marking sweep is due", {
          service: "KbModelChangeDetector",
          method: "observe",
          data: { code: "KB_EMBED_MODEL_CHANGED", model: result.model, dimensions: result.dimensions },
        });
      }
    } catch {
      /* logging never throws out of the sweeper */
    }
  }
}
