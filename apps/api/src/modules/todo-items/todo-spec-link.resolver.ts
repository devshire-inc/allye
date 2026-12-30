import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { OPEN_PROJECT, OPEN_TEAM } from '../../access/identity/open-team.js';
import { ProjectAccessService } from '../projects/shared/project-access.service.js';
import { prismaErrorSummary, specNotFoundOrUnreadable } from './todo-errors.js';
import type { TodoSpecView } from './todo-items.mapper.js';

/**
 * Who is asking, as the todo route sees it (ALY-145 AC-22): straight from `req.user`, so an absent or empty
 * `teamIds` means no readable team. It never falls back to the active team.
 */
export interface TodoSpecContext {
  userId: string;
  tenantId: string;
  teamIds: string[];
}

export function buildTodoSpecContext(req: any): TodoSpecContext {
  const user = req?.user ?? {};
  return {
    userId: user.userId,
    tenantId: user.tenantId,
    teamIds: Array.isArray(user.teamIds) ? user.teamIds.filter((t: unknown) => typeof t === 'string') : [],
  };
}

/** A caller without a request context reads nothing (fail closed). */
export function failClosedSpecContext(userId: string): TodoSpecContext {
  return { userId, tenantId: '', teamIds: [] };
}

export type ReadableSpec = Extract<TodoSpecView, { state: 'ok' }>;

/**
 * Columns read from a spec row. The read path loads rows of ANY tenant so that a link can read
 * `unavailable` (AC-13, D-11): no field of a row the caller cannot read may ever reach the output.
 * The team is not selected (a nested relation costs one more query): both queries filter on `OPEN_PROJECT`.
 */
const SPEC_SELECT = {
  id: true,
  key: true,
  title: true,
  status: true,
  tenant_id: true,
  deleted_at: true,
  project: { select: { key: true, team_id: true, deleted_at: true } },
} as const;

/**
 * The spec link of a todo (ALY-145 D-06, D-07). The stored `spec_id` is never an authorization: readability is
 * decided in memory, with the same rule as reading the spec (`ProjectAccessService.readableSpecIds`), from the
 * request context only. Missing and unreadable specs take the same query path and answer the same way.
 */
@Injectable()
export class TodoSpecLinkResolver {
  private readonly logger = new Logger(TodoSpecLinkResolver.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ProjectAccessService,
  ) {}

  /**
   * Spec by key for a write or a filter: one lookup by (tenant, key) among live specs, then one readability check
   * (always run, even when nothing was found). Missing and unreadable throw the identical 404.
   */
  async resolveForWrite(ctx: TodoSpecContext, specKey: string): Promise<ReadableSpec> {
    try {
      const found = await this.prisma.spec.findFirst({
        where: { tenant_id: ctx.tenantId, key: specKey, deleted_at: null, project: OPEN_PROJECT },
        select: SPEC_SELECT,
      });
      const readable = await this.readable(ctx, found ? [found] : []);
      if (!found || !readable.has(found.id)) throw specNotFoundOrUnreadable(specKey);
      return toReadable(found);
    } catch (error) {
      throw this.generic(error);
    }
  }

  /**
   * Specs of a page of todos in two queries whatever the number of todos (spec rows, then the readability check).
   * Per id: the spec (`ok`) or `{ state: 'unavailable' }`. A linked id without a row is a spec whose project or team
   * is deleted (ALY-361): the foreign key empties the link when a spec row goes, so that todo reads `spec: null`.
   */
  async resolveForRead(ctx: TodoSpecContext, specIds: ReadonlyArray<string | null | undefined>): Promise<Map<string, TodoSpecView>> {
    const ids = [...new Set(specIds.filter((id): id is string => typeof id === 'string'))];
    const out = new Map<string, TodoSpecView>();
    if (ids.length === 0) return out;
    try {
      const rows = await this.prisma.spec.findMany({ where: { id: { in: ids }, project: OPEN_PROJECT }, select: SPEC_SELECT });
      const readable = await this.readable(ctx, rows);
      for (const id of ids) out.set(id, { state: 'unavailable' });
      for (const row of rows) if (readable.has(row.id)) out.set(row.id, toReadable(row));
      return out;
    } catch (error) {
      throw this.generic(error);
    }
  }

  /** Only for rows of a query filtered on `OPEN_PROJECT`. */
  private async readable(ctx: TodoSpecContext, rows: Array<{ id: string; tenant_id: string; deleted_at: Date | null; project: { team_id: string; deleted_at: Date | null } }>) {
    // the team date `readableSpecIds` demands is stated here because the `OPEN_PROJECT` filter of the query proved it
    const open = rows.map((row) => ({ ...row, project: { ...row.project, team: OPEN_TEAM } }));
    const decided = await this.access.readableSpecIds(ctx, open);
    // AC-22: no teams on the request means no readable spec, whatever the flag or permissions; like
    // TenantSecurityGuard on the spec routes, no tenant means nothing either
    return Array.isArray(ctx.teamIds) && ctx.teamIds.length > 0 && !!ctx.tenantId ? decided : new Set<string>();
  }

  private generic(error: unknown): unknown {
    const prisma = prismaErrorSummary(error);
    if (prisma === null) return error;
    this.logger.error(`Spec link query failed: code=${prisma.code} target=${prisma.target}`);
    return new InternalServerErrorException('Could not complete the todo operation');
  }
}

function toReadable(row: { id: string; key: string; title: string; status: unknown; project: { key: string } }): ReadableSpec {
  return { state: 'ok', id: row.id, key: row.key, title: row.title, status: String(row.status), project_key: row.project.key };
}
