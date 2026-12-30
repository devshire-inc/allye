import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { isTeamDeleted } from '../../access/identity/open-team.js';
import { Attachment, Prisma } from '@prisma/client';

export interface CreateAttachmentData {
  tenant_id: string;
  team_id: string;
  entity_type: string;
  entity_id: string;
  storage_path: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  width?: number;
  height?: number;
  created_by: string;
}

/** Raised by `create` when another row already registers the same storage object. */
export class StoragePathAlreadyRegisteredError extends Error {
  constructor() {
    super('storage.path_already_registered');
  }
}

@Injectable()
export class StorageRepository {
  constructor(private readonly db: PrismaService) {}

  /**
   * Registers the attachment unless its storage object is already registered. The check and the insert
   * run in one transaction behind a per-(tenant, path) advisory lock, so concurrent registrations of
   * the same path cannot both succeed. `assertRoom` raises when the file does not fit the plan; it counts on this
   * transaction, after the path lock and the duplicate check (ALY-342 BR-12).
   */
  async create(
    data: CreateAttachmentData,
    assertRoom: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<Attachment> {
    return this.db.$transaction(async (tx) => {
      const lockKey = `${data.tenant_id}:${data.storage_path}`;
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}::text, 0))`);
      const existing = await tx.attachment.findFirst({
        where: { tenant_id: data.tenant_id, storage_path: data.storage_path },
        select: { id: true },
      });
      if (existing) throw new StoragePathAlreadyRegisteredError();
      await assertRoom(tx);
      return tx.attachment.create({ data });
    });
  }

  async findByEntity(tenantId: string, entityType: string, entityId: string): Promise<Attachment[]> {
    return this.db.attachment.findMany({
      where: {
        tenant_id: tenantId,
        entity_type: entityType,
        entity_id: entityId,
      },
      orderBy: { created_at: 'desc' },
    });
  }

  async findById(id: string, tenantId: string): Promise<Attachment | null> {
    return this.db.attachment.findFirst({
      where: { id, tenant_id: tenantId },
    });
  }

  /** One tenant-scoped query for a batch of ids; unknown ids are simply absent from the result. */
  async findByIds(tenantId: string, ids: string[]): Promise<Attachment[]> {
    if (ids.length === 0) return [];
    return this.db.attachment.findMany({ where: { tenant_id: tenantId, id: { in: ids } } });
  }

  /** Other attachment rows pointing at the same storage object (copies made by the Work Items migration). */
  async countOthersWithStoragePath(storagePath: string, excludeId: string): Promise<number> {
    return this.db.attachment.count({ where: { storage_path: storagePath, id: { not: excludeId } } });
  }

  /** Attachment already registered for this storage object (tenant-scoped), or null. */
  async findByStoragePath(tenantId: string, storagePath: string): Promise<Attachment | null> {
    return this.db.attachment.findFirst({ where: { tenant_id: tenantId, storage_path: storagePath } });
  }

  /**
   * Subset of `paths` registered by any attachment row, in any tenant (the cleanup must never remove
   * an object some row still points at). Chunked to keep the IN list small.
   */
  async findRegisteredStoragePaths(paths: string[]): Promise<string[]> {
    const registered: string[] = [];
    for (let i = 0; i < paths.length; i += 500) {
      const rows = await this.db.attachment.findMany({
        where: { storage_path: { in: paths.slice(i, i + 500) } },
        select: { storage_path: true },
      });
      registered.push(...rows.map((r) => r.storage_path));
    }
    return registered;
  }

  /** Comment-typed attachment rows whose comment no longer exists (bounded batch, oldest first). */
  async findOrphanCommentAttachments(
    limit: number,
  ): Promise<Array<{ id: string; tenant_id: string; storage_path: string }>> {
    return this.db.$queryRaw<Array<{ id: string; tenant_id: string; storage_path: string }>>(Prisma.sql`
      SELECT a.id, a.tenant_id, a.storage_path
      FROM attachments a
      WHERE a.entity_type = 'comment'
        AND NOT EXISTS (SELECT 1 FROM comments c WHERE c.id = a.entity_id AND c.tenant_id = a.tenant_id)
      ORDER BY a.created_at ASC
      LIMIT ${limit}`);
  }

  /** Tenant-scoped bulk delete by id. */
  async deleteManyByIds(tenantId: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.db.attachment.deleteMany({ where: { tenant_id: tenantId, id: { in: ids } } });
  }

  /** True when one of the teams was deleted (ALY-361 BR-01). */
  async anyTeamDeleted(teamIds: string[]): Promise<boolean> {
    for (const id of new Set(teamIds)) if (await isTeamDeleted(this.db, id)) return true;
    return false;
  }

  /** Entity and own team of a comment (tenant-scoped), or null when the comment does not exist. */
  async findCommentEntity(
    tenantId: string,
    commentId: string,
  ): Promise<{ entity_type: string; entity_id: string; team_id: string } | null> {
    return this.db.comment.findFirst({
      where: { id: commentId, tenant_id: tenantId },
      select: { entity_type: true, entity_id: true, team_id: true },
    });
  }

  async delete(id: string): Promise<void> {
    await this.db.attachment.delete({ where: { id } });
  }
}
