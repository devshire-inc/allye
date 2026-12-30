import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../../database/prisma.service.js";
import type { KbPagesDb } from "../../pages/kb-pages.repository.js";
import { UTC_TODAY } from "./kb-chunks.repository.js";

/**
 * Prisma queries only for `kb_tenant_settings` and the tenant-wide vector nulling (ALY-48 AC-04,
 * AC-05, D-114, D-115). Every statement is scoped by the tenant id the service took from the principal.
 */
@Injectable()
export class KbTenantSettingsRepository {
  constructor(private readonly prisma: PrismaService) {}

  transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>, options: { timeoutMs: number; maxWaitMs: number }): Promise<T> {
    return this.prisma.$transaction(fn, { timeout: options.timeoutMs, maxWait: options.maxWaitMs });
  }

  /** Transaction-local statement timeout (reset at commit or rollback). */
  async setStatementTimeout(tx: Prisma.TransactionClient, ms: number): Promise<void> {
    await tx.$executeRaw(Prisma.sql`SELECT set_config('statement_timeout', ${String(ms)}, true)`);
  }

  /** The stored flag, or `null` when the tenant has no settings row (the caller applies the default). */
  async findEmbeddingsEnabled(tenantId: string): Promise<boolean | null> {
    const rows = await this.prisma.$queryRaw<Array<{ embeddings_enabled: boolean }>>(Prisma.sql`
      SELECT embeddings_enabled FROM kb_tenant_settings WHERE tenant_id = ${tenantId}`);
    return rows.length > 0 ? rows[0]!.embeddings_enabled : null;
  }

  /** Creates the row when missing; only the flag changes (the daily budget columns are left alone). */
  async upsertEmbeddingsEnabled(tx: Prisma.TransactionClient, tenantId: string, enabled: boolean): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO kb_tenant_settings (tenant_id, embeddings_enabled) VALUES (${tenantId}, ${enabled})
      ON CONFLICT (tenant_id) DO UPDATE SET embeddings_enabled = EXCLUDED.embeddings_enabled`);
  }

  /** The flag under a row lock inside the setting transaction (`null` when the tenant has no row). */
  async lockEmbeddingsEnabled(tx: Prisma.TransactionClient, tenantId: string): Promise<boolean | null> {
    const rows = await tx.$queryRaw<Array<{ embeddings_enabled: boolean }>>(Prisma.sql`
      SELECT embeddings_enabled FROM kb_tenant_settings WHERE tenant_id = ${tenantId} FOR UPDATE`);
    return rows.length > 0 ? rows[0]!.embeddings_enabled : null;
  }

  /**
   * Reserves up to `wanted` chunks of the tenant's daily embedding budget BEFORE the port is called
   * (ALY-48 AC-03, C5). The row is created when missing (enabled by default); then ONE update locks it,
   * resets the counter when `embed_day` is not the current UTC day and grants
   * `min(wanted, budget - used)`, so the counter never overshoots the budget. Returns the chunks granted
   * (0 when the tenant is at budget or disabled) and the UTC day they were reserved on.
   */
  async reserveEmbedBudget(tenantId: string, wanted: number, budget: number): Promise<{ granted: number; day: string | null }> {
    if (wanted <= 0) return { granted: 0, day: null };
    await this.ensureSettingsRow(this.prisma, tenantId);
    const rows = await this.prisma.$queryRaw<Array<{ granted: number; day: string }>>(Prisma.sql`
      UPDATE kb_tenant_settings s
         SET embed_day = ${UTC_TODAY},
             embed_chunks_day = cur.used + LEAST(${wanted}::int, ${budget}::int - cur.used)
        FROM (SELECT tenant_id, CASE WHEN embed_day = ${UTC_TODAY} THEN embed_chunks_day ELSE 0 END AS used
                FROM kb_tenant_settings
               WHERE tenant_id = ${tenantId} AND embeddings_enabled = true
                 FOR UPDATE) cur
       WHERE s.tenant_id = cur.tenant_id AND cur.used < ${budget}::int
      RETURNING LEAST(${wanted}::int, ${budget}::int - cur.used)::int AS granted, s.embed_day::text AS day`);
    const row = rows[0];
    return row && row.granted > 0 ? { granted: row.granted, day: row.day } : { granted: 0, day: null };
  }

  /**
   * Gives back reserved chunks that were never sent to the port (pause, abort, stop), only on the day
   * they were reserved: after midnight the counter belongs to the new day and nothing is given back.
   */
  async releaseEmbedBudget(tenantId: string, count: number, day: string): Promise<void> {
    if (count <= 0) return;
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE kb_tenant_settings
         SET embed_chunks_day = GREATEST(0, embed_chunks_day - ${count}::int)
       WHERE tenant_id = ${tenantId} AND embed_day = ${day}::date`);
  }

  /** The default row (enabled) when the tenant has none, so it can be locked. */
  async ensureSettingsRow(db: KbPagesDb, tenantId: string): Promise<void> {
    await db.$executeRaw(Prisma.sql`
      INSERT INTO kb_tenant_settings (tenant_id) VALUES (${tenantId}) ON CONFLICT (tenant_id) DO NOTHING`);
  }

  /**
   * The flag under a SHARE row lock in the embed step's tx2: a concurrent disable (which updates the
   * row, then nulls the vectors) waits for tx2 or is seen by it; lock order page -> settings -> chunks.
   */
  async shareLockEmbeddingsEnabled(db: KbPagesDb, tenantId: string): Promise<boolean> {
    const rows = await db.$queryRaw<Array<{ embeddings_enabled: boolean }>>(Prisma.sql`
      SELECT embeddings_enabled FROM kb_tenant_settings WHERE tenant_id = ${tenantId} FOR SHARE`);
    return rows[0]?.embeddings_enabled ?? true;
  }

  /** One set-based statement: every stored vector of the tenant goes to null. Returns the rows changed. */
  nullTenantVectors(tx: Prisma.TransactionClient, tenantId: string): Promise<number> {
    return tx.$executeRaw(Prisma.sql`
      UPDATE kb_chunks
         SET embedding = NULL, embedding_model = NULL, embedding_dim = NULL, embedded_at = NULL
       WHERE tenant_id = ${tenantId}
         AND (embedding IS NOT NULL OR embedding_model IS NOT NULL OR embedding_dim IS NOT NULL OR embedded_at IS NOT NULL)`);
  }
}
