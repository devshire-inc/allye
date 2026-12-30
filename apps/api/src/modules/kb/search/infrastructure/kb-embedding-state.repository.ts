import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../../database/prisma.service.js";
import type { KbPagesDb } from "../../pages/kb-pages.repository.js";
import { NOW_UTC } from "../../versions/kb-time.js";

/** The persisted current embedding model of kb and the model-change candidate (ALY-48 D-112). */
export interface KbEmbeddingStateRow {
  model: string;
  dimensions: number;
  candidateModel: string | null;
  candidateDimensions: number | null;
  candidateCount: number;
  /**
   * `changed_at` as epoch milliseconds (UTC; the column is a UTC timestamp(3)). Each instance compares
   * it with the change its last marking pass covered. Optional: absent in rows built by hand.
   */
  changedAtMs?: number | null;
}

interface StateRow {
  model: string;
  dimensions: number;
  candidate_model: string | null;
  candidate_dimensions: number | null;
  candidate_count: number;
  changed_at_ms?: number | null;
}

/** Bound of the wait for the state row lock (SQLSTATE 55P03 after it: busy, retried by a later result). */
const STATE_LOCK_TIMEOUT_MS = 5_000;
/** The model-change transaction touches only this row: short statements. */
const STATE_STATEMENT_TIMEOUT_MS = 5_000;

const STATE_SELECT = Prisma.sql`
  SELECT model, dimensions::int AS dimensions, candidate_model, candidate_dimensions::int AS candidate_dimensions,
         candidate_count::int AS candidate_count,
         (EXTRACT(EPOCH FROM changed_at) * 1000)::float8 AS changed_at_ms
    FROM kb_embedding_state WHERE id = 1`;

function toRow(r: StateRow | undefined): KbEmbeddingStateRow | null {
  if (!r) return null;
  return {
    model: r.model,
    dimensions: r.dimensions,
    candidateModel: r.candidate_model,
    candidateDimensions: r.candidate_dimensions,
    candidateCount: r.candidate_count,
    changedAtMs: r.changed_at_ms === undefined || r.changed_at_ms === null ? null : Number(r.changed_at_ms),
  };
}

/**
 * Reader of the single global `kb_embedding_state` row (C8). The persisted model is read only from
 * this table: kb holds no model-name literal. Not tenant scoped by design (one row, id = 1).
 */
@Injectable()
export class KbEmbeddingStateRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** `null` when the row is missing (the migration seeds it; callers then treat embeddings as off). */
  async readCurrent(db: KbPagesDb = this.prisma): Promise<KbEmbeddingStateRow | null> {
    return toRow((await db.$queryRaw<StateRow[]>(STATE_SELECT))[0]);
  }

  /**
   * Model-change writer (ALY-48 AC-08, C8): inside the caller's short transaction, bounds the lock
   * wait and reads the single row `FOR UPDATE`; every decision of the detector is taken on this
   * locked row, so instances are serialized on it. Lock wait and statement time are transaction local.
   */
  async lockForChange(tx: KbPagesDb): Promise<KbEmbeddingStateRow | null> {
    await tx.$executeRaw(Prisma.sql`SELECT set_config('lock_timeout', ${`${STATE_LOCK_TIMEOUT_MS}ms`}, true)`);
    await tx.$executeRaw(Prisma.sql`SELECT set_config('statement_timeout', ${`${STATE_STATEMENT_TIMEOUT_MS}ms`}, true)`);
    return toRow((await tx.$queryRaw<StateRow[]>(Prisma.sql`${STATE_SELECT} FOR UPDATE`))[0]);
  }

  /**
   * The embed step's write transaction (tx2): the persisted model read `FOR SHARE` after
   * the page and the tenant settings row, before the chunk rows (lock order page -> settings -> state
   * -> chunks). A confirmation waits for this transaction, and this one waits for a confirmation in
   * progress, so a vector is never written for a model that is no longer the persisted one.
   */
  async shareLockCurrent(tx: KbPagesDb): Promise<{ model: string; dimensions: number } | null> {
    const rows = await tx.$queryRaw<Array<{ model: string; dimensions: number }>>(Prisma.sql`
      SELECT model, dimensions::int AS dimensions FROM kb_embedding_state WHERE id = 1 FOR SHARE`);
    return rows[0] ? { model: rows[0].model, dimensions: rows[0].dimensions } : null;
  }

  /** Sets (or clears, `null`) the candidate and its consecutive count; the row must be locked by `lockForChange`. */
  async writeCandidate(tx: KbPagesDb, candidate: { model: string; dimensions: number } | null, count: number): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      UPDATE kb_embedding_state
         SET candidate_model = ${candidate?.model ?? null}::text, candidate_dimensions = ${candidate?.dimensions ?? null}::int,
             candidate_count = ${count}::int
       WHERE id = 1`);
  }

  /** Persists a confirmed model: the candidate is reset and `changed_at` set; the row must be locked. */
  async persistModel(tx: KbPagesDb, target: { model: string; dimensions: number }): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      UPDATE kb_embedding_state
         SET model = ${target.model}::text, dimensions = ${target.dimensions}::int,
             candidate_model = NULL, candidate_dimensions = NULL, candidate_count = 0, changed_at = ${NOW_UTC}
       WHERE id = 1`);
  }
}
