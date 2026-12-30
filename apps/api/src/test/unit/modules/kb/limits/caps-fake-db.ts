import type { Prisma } from "@prisma/client";

/**
 * A tiny in-memory stand-in for the three tables the caps count, answering exactly the statements of
 * `limits/kb-caps.hook.ts` and `limits/version-bytes.metric.ts` (it dispatches on the statement text
 * and applies the bound parameters in their declared order). It is NOT a SQL engine: a statement the
 * production code changes shape of fails loudly here (`unknown statement`), which is the point.
 * Parameter order is part of the contract pinned by the tests; the real-database spec
 * (`kb-realdb/kb-caps.db.integration.spec.ts`) proves the statements themselves.
 */
export interface FakeVersion {
  pageId: string;
  tenantId: string;
  version: number;
  actorId: string;
  source: "human" | "agent" | "migration";
  missionRef: string | null;
  startedAt: Date;
  lastSaveAt: Date;
  restoredFrom?: number | null;
  /** Stored size of content_md (pg_column_size) for the bytes cap. */
  bytes?: number;
}

export interface FakeEvent {
  tenantId: string;
  pageId: string;
  type: string;
  actorId: string;
  source: "human" | "agent" | "migration";
  at: Date;
}

export class FakeCapsDb {
  versions: FakeVersion[] = [];
  events: FakeEvent[] = [];
  statements: Array<{ sql: string; values: unknown[] }> = [];

  asTx(): Prisma.TransactionClient {
    return {
      $queryRaw: async (query: { sql: string; values: unknown[] }) => this.answer(query.sql, query.values),
      $executeRaw: async (query: { sql: string; values: unknown[] }) => {
        this.answer(query.sql, query.values);
        return 0;
      },
    } as unknown as Prisma.TransactionClient;
  }

  private answer(sql: string, values: unknown[]): unknown[] {
    this.statements.push({ sql, values });
    const text = sql.replace(/\s+/g, " ");
    if (text.includes("pg_advisory_xact_lock")) return [];
    if (text.includes("SELECT COALESCE(SUM(b), 0)::bigint AS bytes")) {
      const [tenantId, actorId, start, end, , , limit] = values as [string, string, Date, Date, Date, Date, number];
      const sizes = this.versions
        .filter((v) => v.tenantId === tenantId && v.actorId === actorId && v.lastSaveAt >= start && v.lastSaveAt < end && v.startedAt >= start && v.startedAt < end)
        .sort((a, b) => b.lastSaveAt.getTime() - a.lastSaveAt.getTime())
        .slice(0, limit)
        .map((v) => v.bytes ?? 0);
      return [{ bytes: sizes.reduce((n, b) => n + b, 0) }];
    }
    if (text.includes("FROM kb_page_events")) {
      const [tenantId, actorId, type, start, end] = values as [string, string, string, Date, Date];
      const n = this.events.filter(
        (e) => e.tenantId === tenantId && e.actorId === actorId && e.source === "agent" && e.type === type && e.at >= start && e.at < end,
      ).length;
      return [{ n }];
    }
    if (text.includes("COUNT(DISTINCT page_id)")) {
      const [tenantId, actorId, start, end] = values as [string, string, Date, Date];
      const pages = new Set(
        this.versions
          .filter((v) => v.tenantId === tenantId && v.actorId === actorId && v.source === "agent" && v.lastSaveAt >= start && v.lastSaveAt < end)
          .map((v) => v.pageId),
      );
      return [{ n: pages.size }];
    }
    if (text.includes("SELECT 1 AS one FROM kb_page_versions")) {
      const [pageId, tenantId, actorId, version, start, end] = values as [string, string, string, number, Date, Date];
      const hit = this.versions.some(
        (v) =>
          v.pageId === pageId &&
          v.tenantId === tenantId &&
          v.actorId === actorId &&
          v.source === "agent" &&
          v.version !== version &&
          v.lastSaveAt >= start &&
          v.lastSaveAt < end,
      );
      return hit ? [{ one: 1 }] : [];
    }
    if (text.includes("SELECT COUNT(*)::int AS n FROM kb_page_versions")) {
      const [pageId, tenantId, floor, start, end] = values as [string, string, number, Date, Date];
      const n = this.versions.filter(
        (v) => v.pageId === pageId && v.tenantId === tenantId && v.version > floor && v.startedAt >= start && v.startedAt < end,
      ).length;
      return [{ n }];
    }
    throw new Error(`unknown statement: ${text.slice(0, 120)}`);
  }
}
