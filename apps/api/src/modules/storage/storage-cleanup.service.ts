import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { LoggerService } from '../../common/logging/logger.service.js';
import { StorageRepository } from './storage.repository.js';
import { BUCKET_NAME, isSafePathSegment } from './storage.constants.js';

const GRACE_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 100;
const REMOVE_BATCH = 100;
/** Bounds of one run: entries listed (global and per tenant), objects removed, comment rows reaped. */
const MAX_ENTRIES_SCANNED = 20_000;
const MAX_ENTRIES_PER_TENANT = 2_000;
const MAX_REMOVALS = 1_000;
const MAX_ORPHAN_ROWS = 200;
const OBJECT_NAME = /^[A-Za-z0-9-]+\.(?:jpg|jpeg|png|webp|gif)$/;

type CleanupMode = 'delete' | 'report' | 'off';

interface Entry {
  name: string;
  id: string | null;
  created_at?: string;
}

/** `<tenantId>/<entityType>/<entityId>/<name>.<ext>`: the only shape the cleanup ever touches. */
function isManagedObjectPath(path: string): boolean {
  const parts = path.split('/');
  return parts.length === 4 && parts.slice(0, 3).every(isSafePathSegment) && OBJECT_NAME.test(parts[3]);
}

/**
 * ALY-40 AC-09 / BR-07 / D-06: scheduled cleanup of (1) objects in the `uploads` bucket that no
 * attachment row references and are older than 24h (measured from the object's created_at), and
 * (2) attachment ROWS of comments that no longer exist (the objects they orphan are reclaimed by
 * phase 1 after the grace).
 *
 * Irreversible across all tenants, so:
 * - STORAGE_CLEANUP_MODE: 'delete' (default, D-06 behavior), 'report' (scan and log what would be
 *   removed, change nothing) or 'off' (skip). Any other value falls back to 'report' (fail safe).
 *   It is the operational safety net: markdown content may embed `storage://uploads/<path>` without a
 *   registered attachment row, and such objects are only protected when some row registers them.
 * - Fail closed: a listing or lookup error, or an object without created_at, removes nothing; the
 *   registration lookup is repeated right before each removal batch (a failure skips the batch).
 * - Bounded: each tenant folder has its own scan budget and the start tenant rotates between runs
 *   (in-memory cursor), so one huge tenant cannot starve the others.
 *
 * Every replica runs the cron; this is safe because removals are idempotent (removing an already
 * removed object is harmless). Set STORAGE_CLEANUP_MODE=off on all but one worker to avoid the
 * duplicate scans.
 */
@Injectable()
export class StorageCleanupService {
  private readonly supabase: SupabaseClient;
  private tenantCursor = 0;

  constructor(
    private readonly configService: ConfigService,
    private readonly repository: StorageRepository,
  ) {
    const url = this.configService.get<string>('SUPABASE_URL');
    const key = this.configService.get<string>('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !key) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for storage');
    this.supabase = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
  }

  private mode(): CleanupMode {
    const raw = this.configService.get<string>('STORAGE_CLEANUP_MODE');
    if (raw === undefined || raw === null || raw === '') return 'delete';
    return raw === 'delete' || raw === 'report' || raw === 'off' ? raw : 'report';
  }

  @Cron('0 * * * *')
  async run(): Promise<void> {
    const mode = this.mode();
    if (mode === 'off') return;
    try {
      const orphans = await this.cleanUnregisteredObjects(mode);
      const rows = await this.reapOrphanCommentAttachments(mode);
      LoggerService.logInfo('Storage cleanup finished', {
        data: { mode, orphanObjects: orphans, commentRows: rows },
      });
    } catch (error) {
      this.logError('Storage cleanup failed', error);
    }
  }

  private logError(message: string, error: unknown, data?: Record<string, unknown>) {
    LoggerService.logError(message, { error: error instanceof Error ? error : new Error(String(error)), data });
  }

  /** Pages through one folder; throws on a listing error (the whole phase then removes nothing). */
  private async *entries(prefix: string): AsyncGenerator<Entry> {
    const bucket = this.supabase.storage.from(BUCKET_NAME);
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const { data, error } = await bucket.list(prefix, {
        limit: PAGE_SIZE,
        offset,
        sortBy: { column: 'name', order: 'asc' },
      });
      if (error) throw new Error(`list failed: ${error.message}`);
      const page = (data ?? []) as Entry[];
      yield* page;
      if (page.length < PAGE_SIZE) return;
    }
  }

  private async collectCandidates(): Promise<string[]> {
    const cutoff = Date.now() - GRACE_MS;
    const tenants: string[] = [];
    let scanned = 0;
    for await (const entry of this.entries('')) {
      scanned += 1;
      if (entry.id === null && isSafePathSegment(entry.name)) tenants.push(entry.name);
      if (scanned >= MAX_ENTRIES_SCANNED) break;
    }
    if (tenants.length === 0) return [];

    const start = this.tenantCursor % tenants.length;
    const candidates: string[] = [];
    let visited = 0;
    for (; visited < tenants.length && scanned < MAX_ENTRIES_SCANNED; visited++) {
      const tenant = tenants[(start + visited) % tenants.length];
      let budget = Math.min(MAX_ENTRIES_PER_TENANT, MAX_ENTRIES_SCANNED - scanned);
      const walk = async (prefix: string, depth: number): Promise<void> => {
        for await (const entry of this.entries(prefix)) {
          if (budget <= 0) return;
          budget -= 1;
          scanned += 1;
          const path = `${prefix}/${entry.name}`;
          if (depth < 3) {
            if (entry.id === null) await walk(path, depth + 1);
            continue;
          }
          if (entry.id === null || !isManagedObjectPath(path) || !entry.created_at) continue;
          const created = Date.parse(entry.created_at);
          if (Number.isFinite(created) && created < cutoff) candidates.push(path);
        }
      };
      await walk(tenant, 1);
    }
    // Continue after the last visited tenant when the budget cut the run short; otherwise rotate by one.
    this.tenantCursor = (start + (visited < tenants.length ? Math.max(visited, 1) : 1)) % tenants.length;
    return candidates;
  }

  private async cleanUnregisteredObjects(mode: CleanupMode): Promise<number> {
    let toRemove: string[];
    try {
      const candidates = await this.collectCandidates();
      const registered = new Set(await this.repository.findRegisteredStoragePaths(candidates));
      toRemove = candidates.filter((p) => !registered.has(p)).slice(0, MAX_REMOVALS);
    } catch (error) {
      this.logError('Storage cleanup aborted: nothing removed', error);
      return 0;
    }
    if (mode === 'report') return toRemove.length;

    let removed = 0;
    for (let i = 0; i < toRemove.length; i += REMOVE_BATCH) {
      try {
        // Re-check right before removing: an object registered since the scan is protected.
        const registeredNow = new Set(await this.repository.findRegisteredStoragePaths(toRemove.slice(i, i + REMOVE_BATCH)));
        const batch = toRemove.slice(i, i + REMOVE_BATCH).filter((p) => !registeredNow.has(p));
        if (batch.length === 0) continue;
        const { error } = await this.supabase.storage.from(BUCKET_NAME).remove(batch);
        if (error) throw new Error(error.message);
        removed += batch.length;
      } catch (error) {
        this.logError('Failed to remove orphan objects: batch skipped', error);
      }
    }
    return removed;
  }

  /** Comment-typed rows whose comment is gone; rows only (their objects are reclaimed by phase 1). */
  private async reapOrphanCommentAttachments(mode: CleanupMode): Promise<number> {
    try {
      const rows = await this.repository.findOrphanCommentAttachments(MAX_ORPHAN_ROWS);
      if (mode === 'report' || rows.length === 0) return rows.length;
      const idsByTenant = new Map<string, string[]>();
      for (const row of rows) idsByTenant.set(row.tenant_id, [...(idsByTenant.get(row.tenant_id) ?? []), row.id]);
      for (const [tenantId, ids] of idsByTenant) await this.repository.deleteManyByIds(tenantId, ids);
      return rows.length;
    } catch (error) {
      this.logError('Failed to reap attachments of deleted comments', error);
      return 0;
    }
  }
}
