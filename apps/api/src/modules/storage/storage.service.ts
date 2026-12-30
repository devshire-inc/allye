import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { LoggerService } from '../../common/logging/logger.service.js';
import { StorageRepository, CreateAttachmentData, StoragePathAlreadyRegisteredError } from './storage.repository.js';
import { CreateSignedUrlDto } from './dto/create-signed-url.dto.js';
import { CreateAttachmentDto } from './dto/create-attachment.dto.js';
import { randomUUID } from 'crypto';
import { BUCKET_NAME, isSafePathSegment } from './storage.constants.js';
import { TenantHourlyLimiter } from './storage-rate-limiter.js';
import { sanitizeFilename } from './sanitize-filename.js';
import { MAX_IMAGE_BYTES, verifyImage } from './image-verifier.js';
import { Attachment, ModuleAction, Project } from '@prisma/client';
import { isProjectTarget, NotFoundTarget, ProjectAccessService } from '../projects/shared/project-access.service.js';
import { answerPlanBusy, PlanLimitsService } from '../../common/plan-limits/plan-limits.service.js';
import { PLAN_FEATURES } from '../../common/plan-limits/plan-limits.constants.js';
import { KB_ATTACHMENTS_BUCKET_DEFAULT, KB_ATTACHMENTS_BUCKET_ENV } from '../kb/attachments/attachment-config.js';
import { ProjectsRequestContext } from '../projects/shared/projects-request-context.js';

const TENANT_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIX_PAGE_SIZE = 100;
const PREFIX_REMOVE_BATCH = 100;
/** Folder depth under a tenant prefix is small (entityType/entityId/file, kb page/area/file); deeper is not ours. */
const PREFIX_MAX_DEPTH = 6;

export interface TenantObjectsRemoval {
  removed: number;
  /** Buckets whose listing or removal failed (the operator reruns; the removal is idempotent). */
  failedBuckets: number;
}

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
/** ALY-219 D-11: delivery signed URLs live 60 s; the sign call carries no `download` option (inline). */
const DELIVERY_TTL_SECONDS = 60;
const DELIVERY_SIGN_CONCURRENCY = 10;

export interface SignedAttachment {
  id: string;
  url: string;
  expires_at: string;
}

const MAX_SIZE_BYTES = 10 * 1024 * 1024; // 10MB

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/**
 * ALY-54 D-06 (AC-13, BR-06): true only when `storagePath` is provably an object under
 * `<tenantId>/`. Every segment must be non-empty, neither `.` nor `..`, and use only
 * `[A-Za-z0-9._-]` (so a leading `/`, a backslash, control characters, `%`, `?`, `#` and `;` fail),
 * and the first segment must equal the caller's tenant id.
 */
function isUnderTenantPrefix(storagePath: string, tenantId: string): boolean {
  if (typeof storagePath !== 'string' || !tenantId) return false;
  const segments = storagePath.split('/');
  return (
    segments.length > 1 &&
    segments[0] === tenantId &&
    segments.every(isSafePathSegment)
  );
}

function assertUnderTenantPrefix(storagePath: string, tenantId: string): void {
  if (!isUnderTenantPrefix(storagePath, tenantId)) {
    throw new ForbiddenException('storage.path_outside_tenant');
  }
}

const OBJECT_FILENAME = new RegExp(
  `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(?:${Object.values(MIME_TO_EXT).join('|')})$`,
);

/** ALY-40 AC-02: exactly `<tenant>/<entityType>/<entityId>/<uuid>.<ext>` for the request entity. */
function assertPathMatchesEntity(storagePath: string, tenantId: string, entityType: string, entityId: string): void {
  const prefix = `${tenantId}/${entityType}/${entityId}/`;
  if (!storagePath.startsWith(prefix) || !OBJECT_FILENAME.test(storagePath.slice(prefix.length))) {
    throw new BadRequestException('storage.path_mismatch');
  }
}

/** ALY-219 D-01 / D-13: the one reference clients store; delivery is authorized per request. */
function attachmentUrl(id: string): string {
  return `/api/storage/${id}`;
}

/** The single denial of every delivery read (ALY-219 AC-03): same status and body, no entity id. */
function attachmentNotFound(): NotFoundException {
  return new NotFoundException('storage.attachment_not_found');
}

function isPlanRefusal(error: unknown): boolean {
  return error instanceof HttpException && (error.getResponse() as { code?: unknown } | null)?.code === 'PLAN_LIMIT_REACHED';
}

@Injectable()
export class StorageService {
  private supabase: SupabaseClient;

  constructor(
    private readonly configService: ConfigService,
    private readonly repository: StorageRepository,
    private readonly projectAccess: ProjectAccessService,
    private readonly planLimits: PlanLimitsService,
    /** ALY-238.5 AC-21: per-tenant hourly cap on signed upload URLs, consumed only right before signing. */
    @Optional() private readonly hourlyLimiter: TenantHourlyLimiter = new TenantHourlyLimiter(),
  ) {
    const supabaseUrl = this.configService.get<string>('SUPABASE_URL');
    const supabaseServiceKey = this.configService.get<string>('SUPABASE_SERVICE_ROLE_KEY');

    if (!supabaseUrl || !supabaseServiceKey) {
      throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for storage');
    }

    this.supabase = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
  }

  /**
   * ALY-40 BR-01 / D-05: the project of the attachment's entity in the caller's tenant. A comment is
   * resolved through its own row (entity_type/entity_id). `null` means the entity cannot be resolved:
   * missing, not a project target, or (comment) a parent that is gone. The 404 raised for a comment
   * never names the parent: its notFoundAs is the comment itself.
   */
  private async tryResolveEntityProject(
    ctx: ProjectsRequestContext,
    entityType: string,
    entityId: string,
  ): Promise<{ project: Project; notFoundAs: NotFoundTarget } | null> {
    let targetType = entityType;
    let targetId = entityId;
    const isComment = entityType === 'comment';
    if (isComment) {
      const comment = await this.repository.findCommentEntity(ctx.tenantId, entityId);
      if (!comment) return null;
      targetType = comment.entity_type;
      targetId = comment.entity_id;
    }
    if (!isProjectTarget(targetType)) return null;
    let project: Project;
    try {
      project = await this.projectAccess.resolveTargetProject(ctx, targetType, targetId);
    } catch (error) {
      if (isComment && error instanceof HttpException && error.getStatus() === 404) return null;
      throw error;
    }
    const notFoundAs: NotFoundTarget = isComment
      ? { entity: 'comment', idOrKey: entityId }
      : { entity: targetType, idOrKey: targetId };
    return { project, notFoundAs };
  }

  private async resolveEntityProject(ctx: ProjectsRequestContext, entityType: string, entityId: string) {
    const resolved = await this.tryResolveEntityProject(ctx, entityType, entityId);
    if (!resolved) throw new NotFoundException('storage.entity_not_found');
    return resolved;
  }

  private async authorizeRead(ctx: ProjectsRequestContext, entityType: string, entityId: string) {
    const { project, notFoundAs } = await this.resolveEntityProject(ctx, entityType, entityId);
    await this.projectAccess.assertCanRead(ctx, project, notFoundAs);
    return project;
  }

  private async authorizeWrite(
    ctx: ProjectsRequestContext,
    entityType: string,
    entityId: string,
    action: ModuleAction,
  ) {
    const { project, notFoundAs } = await this.resolveEntityProject(ctx, entityType, entityId);
    await this.projectAccess.assertCanWrite(ctx, project, notFoundAs, action);
    return project;
  }

  async createSignedUploadUrl(
    ctx: ProjectsRequestContext,
    dto: CreateSignedUrlDto,
  ): Promise<{ signedUrl: string; token: string; path: string }> {
    const tenantId = ctx.tenantId;
    await this.authorizeWrite(ctx, dto.entityType, dto.entityId, ModuleAction.insert);
    if (!ALLOWED_MIME_TYPES.includes(dto.mimeType)) {
      throw new BadRequestException('storage.invalid_file_type');
    }
    if (dto.sizeBytes > MAX_SIZE_BYTES) {
      throw new BadRequestException('storage.file_too_large');
    }
    // ALY-238.5 AC-10: refuse before signing when the declared size would push usage over the plan limit.
    await this.planLimits.assertRoomEarly({ tenantId, feature: PLAN_FEATURES.STORAGE_MB, increment: dto.sizeBytes });

    const ext = MIME_TO_EXT[dto.mimeType] || 'bin';
    const storagePath = `${tenantId}/${dto.entityType}/${dto.entityId}/${randomUUID()}.${ext}`;
    assertUnderTenantPrefix(storagePath, tenantId);

    // Only a request that passed authorization, validation and the plan check spends the tenant's hourly
    // budget, so rejected requests cannot burn it.
    if (!this.hourlyLimiter.consume(tenantId, Date.now())) {
      throw new HttpException('storage.rate_limited_hourly', HttpStatus.TOO_MANY_REQUESTS);
    }

    const { data, error } = await this.supabase.storage
      .from(BUCKET_NAME)
      .createSignedUploadUrl(storagePath);

    if (error) {
      LoggerService.logError('Failed to create signed upload URL', {
        error: new Error(error.message),
        data: { storagePath },
      });
      throw new BadRequestException('storage.signing_failed');
    }

    return {
      signedUrl: data.signedUrl,
      token: data.token,
      path: storagePath,
    };
  }

  /**
   * ALY-219 D-10 / BR-02: authorizes one delivery read from the attachment's own row. Order: lookup by
   * (id, tenant), the caller's teams contain the row's team, the entity resolves to a project, `assertCanRead`, tenant-prefix check and
   * image type. Every denial is the same 404, with no creator exception and no parent or entity id.
   */
  async authorizeAttachmentRead(ctx: ProjectsRequestContext, id: string): Promise<Attachment> {
    const attachment = await this.repository.findById(id, ctx.tenantId);
    if (!attachment) throw attachmentNotFound();
    await this.authorizeAttachmentRow(ctx, attachment, new Map());
    return attachment;
  }

  private async authorizeAttachmentRow(
    ctx: ProjectsRequestContext,
    attachment: Attachment,
    resolved: Map<string, Promise<{ project: Project; notFoundAs: NotFoundTarget } | null>>,
  ): Promise<void> {
    if (!ctx.teamIds.includes(attachment.team_id)) throw attachmentNotFound();
    try {
      const key = `${attachment.entity_type}:${attachment.entity_id}`;
      let pending = resolved.get(key);
      if (!pending) {
        pending = this.tryResolveEntityProject(ctx, attachment.entity_type, attachment.entity_id);
        resolved.set(key, pending);
      }
      const entity = await pending;
      if (!entity) throw attachmentNotFound();
      await this.projectAccess.assertCanRead(ctx, entity.project, entity.notFoundAs);
    } catch (error) {
      if (error instanceof HttpException && (error.getStatus() === 403 || error.getStatus() === 404)) {
        throw attachmentNotFound();
      }
      throw error;
    }
    if (!isUnderTenantPrefix(attachment.storage_path, ctx.tenantId)) throw attachmentNotFound();
    if (!ALLOWED_MIME_TYPES.includes(attachment.mime_type)) throw attachmentNotFound();
  }

  /** ALY-219 AC-01: one authorized, signed delivery (the `GET /storage/:id` redirect target). */
  async signAttachment(ctx: ProjectsRequestContext, id: string): Promise<SignedAttachment> {
    return this.signOne(await this.authorizeAttachmentRead(ctx, id));
  }

  /**
   * ALY-219 D-02 / AC-02: signs the distinct ids in request order, all-or-nothing. One lookup query, one
   * entity resolution per distinct entity, signing at concurrency 10. Any unknown or denied id makes the
   * whole call the same 404 before any URL is signed.
   */
  async signAttachments(ctx: ProjectsRequestContext, ids: string[]): Promise<SignedAttachment[]> {
    const distinct = [...new Set(ids.map((id) => id.toLowerCase()))];
    const rows = await this.repository.findByIds(ctx.tenantId, distinct);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const ordered = distinct.map((id) => byId.get(id));
    if (ordered.some((row) => !row)) throw attachmentNotFound();
    const attachments = ordered as Attachment[];

    const resolved = new Map<string, Promise<{ project: Project; notFoundAs: NotFoundTarget } | null>>();
    let denied = false;
    for (const attachment of attachments) {
      try {
        await this.authorizeAttachmentRow(ctx, attachment, resolved);
      } catch (error) {
        if (error instanceof NotFoundException) {
          denied = true;
          continue; // same checks for every id; the answer never says which one failed
        }
        throw error;
      }
    }
    if (denied) throw attachmentNotFound();

    const results: SignedAttachment[] = new Array(attachments.length);
    let next = 0;
    const worker = async () => {
      while (next < attachments.length) {
        const index = next++;
        results[index] = await this.signOne(attachments[index]);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(DELIVERY_SIGN_CONCURRENCY, attachments.length) }, () => worker()),
    );
    return results;
  }

  private async signOne(attachment: Attachment): Promise<SignedAttachment> {
    // Sampled BEFORE signing, so `expires_at` is never later than the real expiry.
    const expiresAt = new Date(Date.now() + DELIVERY_TTL_SECONDS * 1000);
    const { data, error } = await this.supabase.storage
      .from(BUCKET_NAME)
      .createSignedUrl(attachment.storage_path, DELIVERY_TTL_SECONDS);
    if (error) {
      const code = String(
        (error as { status?: number | string; statusCode?: number | string }).status ??
          (error as { statusCode?: number | string }).statusCode ??
          'unknown',
      );
      // Ids and codes only: never the error message (it could carry a URL) nor the storage path.
      LoggerService.logError('storage.sign_failed', {
        error: new Error('storage.sign_failed'),
        data: { attachmentId: attachment.id, code },
      });
      if (code === '404' || /not.?found/i.test(error.message ?? '')) throw attachmentNotFound();
      throw new ServiceUnavailableException('storage.signing_failed');
    }
    if (!data || typeof data.signedUrl !== 'string' || !data.signedUrl) {
      LoggerService.logError('storage.sign_failed', {
        error: new Error('storage.sign_failed'),
        data: { attachmentId: attachment.id, code: 'empty' },
      });
      throw new ServiceUnavailableException('storage.signing_failed');
    }
    return { id: attachment.id, url: data.signedUrl, expires_at: expiresAt.toISOString() };
  }

  async createAttachment(ctx: ProjectsRequestContext, dto: CreateAttachmentDto) {
    const { tenantId, userId } = ctx;
    const project = await this.authorizeWrite(ctx, dto.entityType, dto.entityId, ModuleAction.insert);
    assertUnderTenantPrefix(dto.storagePath, tenantId);
    assertPathMatchesEntity(dto.storagePath, tenantId, dto.entityType, dto.entityId);
    if (await this.repository.findByStoragePath(tenantId, dto.storagePath)) {
      throw new BadRequestException('storage.path_already_registered');
    }
    const info = await this.assertObjectExists(dto.storagePath);
    const verified = await this.verifyStoredObject(dto.storagePath, info.size, info.contentType);

    const data: CreateAttachmentData = {
      tenant_id: tenantId,
      team_id: project.team_id,
      entity_type: dto.entityType,
      entity_id: dto.entityId,
      storage_path: dto.storagePath,
      filename: sanitizeFilename(dto.filename, dto.storagePath.split('.').pop()),
      mime_type: verified.mime,
      size_bytes: verified.size,
      width: verified.width,
      height: verified.height,
      created_by: userId,
    };

    let attachment;
    try {
      // The verified real size is authoritative; the check runs in the transaction that stores the row (ALY-342 BR-12).
      attachment = await answerPlanBusy(() =>
        this.repository.create(data, (tx) =>
          this.planLimits.assertRoom(tx, { tenantId, feature: PLAN_FEATURES.STORAGE_MB, increment: verified.size }),
        ),
      );
    } catch (error) {
      // ALY-238.5 AC-11: a refused upload is removed, after the transaction. A busy answer keeps it, so the client can retry.
      if (isPlanRefusal(error)) await this.removeOwnedObject(dto.storagePath);
      if (error instanceof StoragePathAlreadyRegisteredError) {
        throw new BadRequestException('storage.path_already_registered');
      }
      throw error;
    }
    return {
      ...attachment,
      url: attachmentUrl(attachment.id),
    };
  }

  /** Maps a storage client error: "not found" is a 400, anything else is logged and fails closed (503). */
  private storageError(error: { message?: string }, storagePath: string, op: string): never {
    const status = (error as { status?: number | string; statusCode?: number | string }).status ??
      (error as { statusCode?: number | string }).statusCode;
    if (/not.?found/i.test(error.message ?? '') || String(status) === '404') {
      throw new BadRequestException('storage.object_not_found');
    }
    LoggerService.logError(`Failed to ${op} uploaded object`, {
      error: new Error(error.message),
      data: { storagePath },
    });
    throw new ServiceUnavailableException('storage.verification_failed');
  }

  /** ALY-40 AC-03: the object must exist in the bucket; returns its real size. Other errors fail closed. */
  private async assertObjectExists(storagePath: string): Promise<{ size: number; contentType: string | null }> {
    const { data, error } = await this.supabase.storage.from(BUCKET_NAME).info(storagePath);
    if (error) this.storageError(error, storagePath, 'verify');
    if (!data) throw new BadRequestException('storage.object_not_found');
    const size = (data as { size?: unknown }).size;
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
      LoggerService.logError('Stored object has no usable size', {
        error: new Error('missing size'),
        data: { storagePath },
      });
      throw new ServiceUnavailableException('storage.verification_failed');
    }
    const contentType = (data as { contentType?: unknown }).contentType;
    return { size, contentType: typeof contentType === 'string' ? contentType : null };
  }

  /**
   * ALY-40 AC-04/AC-10: bound the real size before downloading, then sniff the bytes and read the
   * dimensions from the object itself. A rejected object is removed when this registration owns it.
   */
  private async verifyStoredObject(
    storagePath: string,
    size: number,
    contentType: string | null,
  ): Promise<{ mime: string; size: number; width: number; height: number }> {
    if (size > MAX_IMAGE_BYTES) {
      await this.removeOwnedObject(storagePath);
      throw new BadRequestException('storage.file_too_large');
    }
    const { data: blob, error } = await this.supabase.storage.from(BUCKET_NAME).download(storagePath);
    if (error) this.storageError(error, storagePath, 'download');
    if (!blob) throw new BadRequestException('storage.object_not_found');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.length > MAX_IMAGE_BYTES) {
      await this.removeOwnedObject(storagePath);
      throw new BadRequestException('storage.file_too_large');
    }
    const result = verifyImage(bytes);
    // The uploader chooses the Content-Type of the signed upload and the storage serves it back
    // as stored, so it must be one of the allowed image types (missing/unknown fails closed: this is
    // what blocks a polyglot served as text/html). It need not equal the sniffed type: a client may
    // re-encode without relabelling, and the persisted mime_type is the one detected from the bytes.
    // The path extension is only a label (the path regex already limits it to jpg|png|webp|gif).
    const storedType = (contentType ?? '').split(';')[0].trim().toLowerCase();
    const normalizedType = storedType === 'image/jpg' ? 'image/jpeg' : storedType;
    const typeAllowed = ALLOWED_MIME_TYPES.includes(normalizedType);
    if (!typeAllowed || 'rejected' in result) {
      await this.removeOwnedObject(storagePath);
      throw new BadRequestException(
        typeAllowed && 'rejected' in result && result.rejected === 'invalid_dimensions'
          ? 'storage.invalid_dimensions'
          : 'storage.invalid_file_type',
      );
    }
    return { mime: result.mime, size: bytes.length, width: result.width, height: result.height };
  }

  /** Removes a rejected object unless another row references it; failures are logged, never thrown. */
  private async removeOwnedObject(storagePath: string): Promise<void> {
    try {
      const shared = await this.repository.countOthersWithStoragePath(storagePath, NIL_UUID);
      if (shared > 0) return;
      const { error } = await this.supabase.storage.from(BUCKET_NAME).remove([storagePath]);
      if (error) throw new Error(error.message);
    } catch (error) {
      LoggerService.logError('Failed to remove rejected upload', {
        error: error instanceof Error ? error : new Error(String(error)),
        data: { storagePath },
      });
    }
  }

  async listAttachments(ctx: ProjectsRequestContext, entityType: string, entityId: string) {
    const tenantId = ctx.tenantId;
    await this.authorizeRead(ctx, entityType, entityId);
    const attachments = await this.repository.findByEntity(tenantId, entityType, entityId);
    // ALY-54 D-06: a stored path outside the caller tenant keeps its row but gets no URL.
    return attachments.map((a) => ({
      ...a,
      url: isUnderTenantPrefix(a.storage_path, tenantId) ? attachmentUrl(a.id) : null,
    }));
  }

  /**
   * ALY-40 AC-08 / BR-07: removes every attachment row of an entity and its stored objects. Rows go
   * first, then the objects (one count per distinct path, one bucket remove for the unshared ones): a
   * crash leaves orphan objects for the cleanup job, never a row pointing at a missing object. Every
   * step is logged on failure and never thrown, so the caller's own deletion is not blocked.
   */
  async deleteAttachmentsForEntity(tenantId: string, entityType: string, entityId: string): Promise<void> {
    const logFailure = (message: string, error: unknown, data: Record<string, unknown>) =>
      LoggerService.logError(message, { error: error instanceof Error ? error : new Error(String(error)), data });

    let attachments: Awaited<ReturnType<StorageRepository['findByEntity']>>;
    try {
      attachments = await this.repository.findByEntity(tenantId, entityType, entityId);
    } catch (error) {
      logFailure('Failed to list attachments of a deleted entity', error, { entityType, entityId });
      return;
    }

    // Rows first. One failing row must not stop the others; its object is kept (the row survives).
    const deleted: typeof attachments = [];
    for (const attachment of attachments) {
      try {
        await this.repository.delete(attachment.id);
        deleted.push(attachment);
      } catch (error) {
        logFailure('Failed to delete attachment row of a deleted entity', error, { attachmentId: attachment.id });
      }
    }

    // One representative row per distinct path (the other rows of that path are already deleted).
    const byPath = new Map<string, string>();
    for (const attachment of deleted) {
      if (isUnderTenantPrefix(attachment.storage_path, tenantId) && !byPath.has(attachment.storage_path)) {
        byPath.set(attachment.storage_path, attachment.id);
      }
    }
    const removable: string[] = [];
    for (const [path, id] of byPath) {
      try {
        if ((await this.repository.countOthersWithStoragePath(path, id)) === 0) removable.push(path);
      } catch (error) {
        logFailure('Failed to check shared attachment object', error, { storagePath: path });
      }
    }
    if (removable.length === 0) return;
    try {
      const { error } = await this.supabase.storage.from(BUCKET_NAME).remove(removable);
      if (error) throw new Error(error.message);
    } catch (error) {
      logFailure('Failed to delete objects of a deleted entity', error, { storagePaths: removable });
    }
  }

  /** The caller's right on a file whose entity has no project: its author or its team, while the teams involved are open. */
  private async canDeleteWithoutProject(ctx: ProjectsRequestContext, attachment: Attachment): Promise<boolean> {
    if (isProjectTarget(attachment.entity_type)) return false;
    if (attachment.created_by !== ctx.userId && !ctx.teamIds.includes(attachment.team_id)) return false;
    const comment =
      attachment.entity_type === 'comment'
        ? await this.repository.findCommentEntity(ctx.tenantId, attachment.entity_id)
        : null;
    if (comment && isProjectTarget(comment.entity_type)) return false;
    return !(await this.repository.anyTeamDeleted([attachment.team_id, ...(comment ? [comment.team_id] : [])]));
  }

  async deleteAttachment(ctx: ProjectsRequestContext, id: string) {
    const tenantId = ctx.tenantId;
    const attachment = await this.repository.findById(id, tenantId);
    if (!attachment) {
      throw new NotFoundException('storage.attachment_not_found');
    }
    // BR-01 / AC-05: the entity must resolve and be readable; the creator needs nothing more, anyone
    // else needs write access to the entity's project. A row whose entity can no longer be resolved
    // (legacy entity type, comment without a project parent) is authorized by team membership or
    // authorship, still tenant-scoped (ALY-40), while its team is open. A comment on a project
    // target that is gone or closed never gets there: the project decides, not the row (ALY-361 AC-06).
    const resolved = await this.tryResolveEntityProject(ctx, attachment.entity_type, attachment.entity_id);
    if (resolved) {
      await this.projectAccess.assertCanRead(ctx, resolved.project, resolved.notFoundAs);
      if (attachment.created_by !== ctx.userId) {
        try {
          await this.projectAccess.assertCanWrite(ctx, resolved.project, resolved.notFoundAs, ModuleAction.update);
        } catch (error) {
          if (error instanceof ForbiddenException) throw new ForbiddenException('storage.forbidden');
          throw error;
        }
      }
    } else if (!(await this.canDeleteWithoutProject(ctx, attachment))) {
      throw new NotFoundException('storage.entity_not_found');
    }
    assertUnderTenantPrefix(attachment.storage_path, tenantId);

    // The Work Items migration copies attachment rows onto the new entities with the SAME
    // storage_path: only remove the object when no other row references it.
    const sharedBy = await this.repository.countOthersWithStoragePath(attachment.storage_path, id);
    const { error } = sharedBy > 0
      ? { error: null }
      : await this.supabase.storage.from(BUCKET_NAME).remove([attachment.storage_path]);

    if (error) {
      LoggerService.logError('Failed to delete file from storage', {
        error: new Error(error.message),
        data: { storagePath: attachment.storage_path },
      });
    }

    // Delete from database
    await this.repository.delete(id);
  }

  /**
   * ALY-245.6 (AC-16): a short-lived signed download URL for one stored object, for the account export. `uploads` signs
   * in the attachments bucket, `kb` in the KB attachments bucket. Returns null when signing fails (the export then
   * lists the file without a URL); the object path is never logged.
   */
  async signDownloadUrl(bucket: 'uploads' | 'kb', objectPath: string, ttlSeconds: number): Promise<string | null> {
    const bucketName =
      bucket === 'kb' ? this.configService.get<string>(KB_ATTACHMENTS_BUCKET_ENV) || KB_ATTACHMENTS_BUCKET_DEFAULT : BUCKET_NAME;
    try {
      const { data, error } = await this.supabase.storage.from(bucketName).createSignedUrl(objectPath, ttlSeconds);
      if (error || !data || typeof data.signedUrl !== 'string' || !data.signedUrl) return null;
      return data.signedUrl;
    } catch {
      return null;
    }
  }

  /**
   * ALY-245.4 (AC-07, BR-07): removes every object under the tenant's prefix in the uploads bucket (`<tenant>/`) and
   * in the KB attachments bucket (`kb/<tenant>/`). Idempotent (a missing object is harmless, a rerun lists nothing)
   * and never throws: a failure is counted per bucket and logged with ids only. The tenant id must be a UUID, so a
   * bad value can never turn the prefix into the whole bucket or a path traversal; otherwise nothing is touched.
   */
  async removeTenantObjects(tenantId: string): Promise<TenantObjectsRemoval> {
    if (typeof tenantId !== 'string' || !TENANT_ID_SHAPE.test(tenantId)) {
      LoggerService.logError('Tenant storage removal refused: invalid tenant id');
      return { removed: 0, failedBuckets: 0 };
    }
    const kbBucket = this.configService.get<string>(KB_ATTACHMENTS_BUCKET_ENV) || KB_ATTACHMENTS_BUCKET_DEFAULT;
    const targets: Array<{ bucket: string; prefix: string }> = [
      { bucket: BUCKET_NAME, prefix: tenantId },
      { bucket: kbBucket, prefix: `kb/${tenantId}` },
    ];
    const result: TenantObjectsRemoval = { removed: 0, failedBuckets: 0 };
    for (const { bucket, prefix } of targets) {
      try {
        result.removed += await this.removeUnderPrefix(bucket, prefix);
      } catch {
        result.failedBuckets += 1;
        LoggerService.logError('Tenant storage removal failed', { data: { tenantId, bucket } });
      }
    }
    return result;
  }

  private async removeUnderPrefix(bucketName: string, prefix: string): Promise<number> {
    const bucket = this.supabase.storage.from(bucketName);
    const files: string[] = [];
    const walk = async (folder: string, depth: number): Promise<void> => {
      for (let offset = 0; ; offset += PREFIX_PAGE_SIZE) {
        const { data, error } = await bucket.list(folder, {
          limit: PREFIX_PAGE_SIZE,
          offset,
          sortBy: { column: 'name', order: 'asc' },
        });
        if (error) throw new Error('list failed');
        const page = (data ?? []) as Array<{ name: string; id: string | null }>;
        for (const entry of page) {
          if (!isSafePathSegment(entry.name)) continue;
          const path = `${folder}/${entry.name}`;
          if (entry.id === null) {
            if (depth < PREFIX_MAX_DEPTH) await walk(path, depth + 1);
          } else {
            files.push(path);
          }
        }
        if (page.length < PREFIX_PAGE_SIZE) return;
      }
    };
    await walk(prefix, 1);
    let removed = 0;
    for (let i = 0; i < files.length; i += PREFIX_REMOVE_BATCH) {
      const batch = files.slice(i, i + PREFIX_REMOVE_BATCH);
      const { error } = await bucket.remove(batch);
      if (error) throw new Error('remove failed');
      removed += batch.length;
    }
    return removed;
  }
}
