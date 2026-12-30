import { Inject, Injectable, InternalServerErrorException, Logger, Optional, BadRequestException } from "@nestjs/common";
import { TodoItemsRepository } from "./infrastructure/todo-items.repository";
import { prismaErrorSummary, todoNotFound } from "./todo-errors.js";
import { presentTodo, resolveDateWrite, utcDay } from "./todo-dates.js";
import { resolveTagWrite } from "./todo-tags.js";
import { resolveStatusWrite } from "./todo-status-transition.js";
import { SystemTodoClock, TODO_CLOCK, TodoClock } from "./todo-clock.js";
import {
  CreateTodoItemDto,
  TodoStatus,
  TodoPriority,
} from "./dto/create-todo-item.dto";
import { UpdateTodoItemDto } from "./dto/update-todo-item.dto";
import { TodoFilterDto } from "./dto/todo-filter.dto";
import { TodoViewsRepository } from "./infrastructure/todo-views.repository.js";
import { TodoViewCountsQueryDto, TodoViewQueryWithSpecDto } from "./dto/todo-view.dto.js";
import { specFor, toChecklistItemResource, toTodoResource, TodoRow, TodoSpecView, withSpec } from "./todo-items.mapper.js";
import { failClosedSpecContext, TodoSpecContext, TodoSpecLinkResolver } from "./todo-spec-link.resolver.js";
import { TodoChecklistRepository } from "./infrastructure/todo-checklist.repository.js";
import { encodeCursor } from "./todo-cursor.js";
import { resolveUtcOffset, resolveViewDay, TodoBucket } from "./todo-view-query.js";

type ChecklistCounts = { total: number; done: number };
const NO_CHECKLIST: ChecklistCounts = { total: 0, done: 0 };

@Injectable()
export class TodoItemsService {
  private readonly logger = new Logger(TodoItemsService.name);

  private readonly clock: TodoClock;

  constructor(
    private readonly repository: TodoItemsRepository,
    @Optional() @Inject(TODO_CLOCK) clock?: TodoClock,
    @Optional() private readonly views?: TodoViewsRepository,
    @Optional() private readonly checklist?: TodoChecklistRepository,
    @Optional() private readonly specs?: TodoSpecLinkResolver,
  ) {
    this.clock = clock ?? new SystemTodoClock();
  }

  /** The UTC day "now", read through the injectable clock (AC-10). */
  private todayUtc(): string {
    return utcDay(this.clock.now());
  }

  private specResolver(): TodoSpecLinkResolver {
    if (!this.specs) throw new Error("TodoSpecLinkResolver is not provided");
    return this.specs;
  }

  /**
   * `spec` of each row from the request context, in one resolver batch for the whole page (D-06). Rows without a
   * link need no query; the stored id never authorizes anything.
   */
  private async specMap(userId: string, rows: TodoRow[], ctx?: TodoSpecContext) {
    if (!rows.some((r) => typeof r.spec_id === "string")) return new Map();
    return this.specResolver().resolveForRead(ctx ?? failClosedSpecContext(userId), rows.map((r) => r.spec_id));
  }

  /**
   * The legacy row presented with `spec` and, when the checklist repository is wired, `checklist_total` /
   * `checklist_done` (additive fields). `known` carries counts the caller already has (create: 0/0, GET :id);
   * otherwise ONE grouped query scoped by user_id answers.
   */
  private async presentWithSpec(
    userId: string,
    row: TodoRow,
    ctx?: TodoSpecContext,
    known?: ChecklistCounts,
  ): Promise<TodoRow> {
    const resolved = await this.specMap(userId, [row], ctx);
    const counts = await this.countMap(userId, [row], known && { [row.id]: known });
    return this.shape(row, resolved, counts);
  }

  /** Checklist counts per todo id for a page: one grouped query, or nothing when the repository is not wired. */
  private async countMap(userId: string, rows: TodoRow[], known?: Record<string, ChecklistCounts>) {
    if (!this.checklist) return undefined;
    if (known && rows.every((r) => known[r.id])) return new Map(Object.entries(known));
    const ids = rows.map((r) => r.id).filter((id): id is string => typeof id === 'string');
    return this.guarded(() => this.checklist!.countsForTodos(userId, ids));
  }

  private shape(row: TodoRow, resolved: ReadonlyMap<string, TodoSpecView>, counts?: ReadonlyMap<string, ChecklistCounts>): TodoRow {
    const out = withSpec(presentTodo(row), specFor(row, resolved));
    if (!counts) return out;
    const c = counts.get(row.id) ?? NO_CHECKLIST;
    return { ...out, checklist_total: c.total, checklist_done: c.done };
  }

  /** Link change of a write: undefined = unchanged, null = unlink, a key = the readable spec's id (404 otherwise). */
  private async resolveSpecWrite(userId: string, specKey: string | null | undefined, ctx?: TodoSpecContext) {
    if (specKey === undefined) return {};
    if (specKey === null) return { spec_id: null };
    const spec = await this.specResolver().resolveForWrite(ctx ?? failClosedSpecContext(userId), specKey);
    return { spec_id: spec.id };
  }

  async create(userId: string, createTodoItemDto: CreateTodoItemDto, ctx?: TodoSpecContext) {
    // scheduledFor / legacy dueDate: lockstep columns and the past-date rule (BR-03, BR-10)
    const dates = resolveDateWrite(
      { scheduledFor: createTodoItemDto.scheduledFor, dueDate: createTodoItemDto.dueDate },
      null,
      this.todayUtc(),
    );

    const statusColumns = resolveStatusWrite(null, createTodoItemDto.status, this.clock.now());

    const tags = resolveTagWrite(createTodoItemDto.tags, null);

    // the spec is resolved last of the validations and stored in the same write as the other fields (AC-11)
    const link = await this.resolveSpecWrite(userId, createTodoItemDto.specKey, ctx);
    const { specKey: _key, ...rest } = this.withTags(createTodoItemDto, tags);

    return this.presentWithSpec(
      userId,
      await this.guarded(() => this.repository.create(userId, { ...rest, ...link }, dates, statusColumns)),
      ctx,
      NO_CHECKLIST,
    );
  }

  private viewsRepository(): TodoViewsRepository {
    if (!this.views) throw new Error("TodoViewsRepository is not provided");
    return this.views;
  }

  /** GET views: per-view totals, the Today groups, closed_today and `version` (D-04, D-12). */
  async getViewCounts(userId: string, query: TodoViewCountsQueryDto) {
    const today = resolveViewDay(query.today, this.clock.now());
    const offset = resolveUtcOffset(query.utc_offset);
    const c = await this.guarded(() => this.viewsRepository().countViews(userId, today, offset));
    return {
      today: {
        total: c.today_total,
        overdue: c.today_overdue,
        now: c.today_now,
        later: c.today_later,
        closed_today: c.closed_today,
      },
      upcoming: c.upcoming,
      someday: c.someday,
      logbook: c.logbook,
      version: `${c.total}:${c.max_updated_at ?? ""}`,
    };
  }

  /** GET views/:bucket: one keyset page of the caller's todos in the bucket (D-03, D-09). */
  async getView(userId: string, bucket: TodoBucket, query: TodoViewQueryWithSpecDto, ctx?: TodoSpecContext) {
    const today = resolveViewDay(query.today, this.clock.now());
    // an unreadable spec filter is the same 404 as a missing one (BR-07); the page stays the caller's own todos
    const specId =
      query.spec === undefined ? undefined : (await this.specResolver().resolveForWrite(ctx ?? failClosedSpecContext(userId), query.spec)).id;
    const page = await this.guarded(() =>
      this.viewsRepository().listView(userId, {
        bucket,
        today,
        sort: query.sort,
        limit: query.limit,
        cursor: query.cursor,
        filters: { q: query.q, priority: query.priority, tag: query.tag, category: query.category, specId },
      }),
    );
    const resolved = await this.specMap(userId, page.rows, ctx);
    return {
      items: page.rows.map((row) => toTodoResource(row, { spec: specFor(row, resolved) })),
      next_cursor: page.hasMore && page.lastKey ? encodeCursor(bucket, page.sort, page.lastKey) : null,
    };
  }

  async findAll(userId: string, filters: TodoFilterDto = {}, ctx?: TodoSpecContext) {
    // an unreadable spec filter is the same 404 as a missing one (BR-07); the page stays the caller's own todos
    const specId =
      filters.spec === undefined
        ? undefined
        : (await this.specResolver().resolveForWrite(ctx ?? failClosedSpecContext(userId), filters.spec)).id;
    const rows = await this.guarded(() =>
      specId === undefined ? this.repository.findAll(userId, filters) : this.repository.findAll(userId, filters, specId),
    );
    if (!Array.isArray(rows)) return rows;
    // one spec batch and one grouped count query for the whole page, whatever its size (D-06)
    const resolved = await this.specMap(userId, rows, ctx);
    const counts = await this.countMap(userId, rows);
    return rows.map((row) => this.shape(row, resolved, counts));
  }

  /**
   * The ONE owner-scoped lookup (BR-02): every id-based path goes through it, so a todo of another user and an
   * unknown id throw the same TODO_NOT_FOUND and nothing is logged that tells them apart.
   */
  async findOwned(userId: string, id: string) {
    const todoItem = await this.guarded(() => this.repository.findOne(userId, id));
    if (!todoItem) {
      throw todoNotFound();
    }
    return todoItem;
  }

  /** The v1 todo plus the full ordered `checklist` and its counts (ALY-145 AC-08); nothing else changes. */
  async findOne(userId: string, id: string, ctx?: TodoSpecContext) {
    const stored = await this.findOwned(userId, id);
    if (!this.checklist) return this.presentWithSpec(userId, stored, ctx);
    const items = (await this.guarded(() => this.checklist!.list(userId, id))).map(toChecklistItemResource);
    const todo = await this.presentWithSpec(userId, stored, ctx, { total: items.length, done: items.filter((i) => i.done).length });
    return { ...todo, checklist: items };
  }

  async update(
    userId: string,
    id: string,
    updateTodoItemDto: UpdateTodoItemDto,
    ctx?: TodoSpecContext,
  ) {
    const stored = await this.findOwned(userId, id);

    // The past-date rule applies only when the day changes: an overdue todo stays editable (BR-10, D-12)
    const dates = resolveDateWrite(
      { scheduledFor: updateTodoItemDto.scheduledFor, dueDate: updateTodoItemDto.dueDate },
      stored,
      this.todayUtc(),
    );

    const statusColumns = resolveStatusWrite(
      stored.status as TodoStatus,
      updateTodoItemDto.status,
      this.clock.now(),
    );

    // only tags that change are validated; unchanged legacy tags are never rewritten (BR-05, D-14)
    const tags = resolveTagWrite(updateTodoItemDto.tags, stored.tags ?? []);
    // the owner's todo is looked up first, so a foreign id never reaches the spec lookup (TODO_NOT_FOUND)
    const link = await this.resolveSpecWrite(userId, updateTodoItemDto.specKey, ctx);
    const { specKey: _key, ...data } = this.withTags(updateTodoItemDto, tags);

    return this.presentWithSpec(
      userId,
      await this.ownedWrite(() => this.repository.update(userId, id, { ...data, ...link }, dates, statusColumns)),
      ctx,
    );
  }

  async updateStatus(userId: string, id: string, status: TodoStatus, ctx?: TodoSpecContext) {
    const todoItem = await this.findOwned(userId, id);

    // Validações de negócio
    if (
      status === TodoStatus.COMPLETED &&
      todoItem.due_date &&
      new Date(todoItem.due_date) < new Date()
    ) {
      // Log de warning: item completado após vencimento
      this.logger.warn(`Todo item ${id} completed after due date`);
    }

    const statusColumns = resolveStatusWrite(todoItem.status as TodoStatus, status, this.clock.now());

    return this.presentWithSpec(
      userId,
      await this.ownedWrite(() => this.repository.updateStatus(userId, id, status, statusColumns)),
      ctx,
    );
  }

  async updatePriority(userId: string, id: string, priority: TodoPriority, ctx?: TodoSpecContext) {
    await this.findOwned(userId, id);

    return this.presentWithSpec(
      userId,
      await this.ownedWrite(() => this.repository.updatePriority(userId, id, priority)),
      ctx,
    );
  }

  async remove(userId: string, id: string) {
    await this.findOwned(userId, id);

    // the deleted row is echoed without its stored link; no spec is resolved for a todo that is gone
    const removed = presentTodo(await this.ownedWrite(() => this.repository.remove(userId, id)));
    return removed && typeof removed === "object" ? withSpec(removed, null) : removed;
  }

  /** The DTO with `tags` replaced by the normalized list, or without `tags` when they are not to be written. */
  private withTags<T extends { tags?: string[] }>(dto: T, tags: ReturnType<typeof resolveTagWrite>): T {
    const { tags: _sent, ...rest } = dto;
    return (tags.write ? { ...rest, tags: tags.tags } : rest) as T;
  }

  /**
   * Runs one repository call. A Prisma failure is logged by code and `meta.target` only and rethrown as a generic
   * 500: Prisma's own message carries the todo's title, content or search text (BR-09, AC-15). With
   * `missingIsNotFound`, a row deleted between the lookup and the write (P2025) answers the same TODO_NOT_FOUND.
   */
  private async guarded<T>(operation: () => Promise<T>, missingIsNotFound = false): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      const prisma = prismaErrorSummary(error);
      if (prisma === null) throw error;
      if (missingIsNotFound && prisma.code === "P2025") throw todoNotFound();
      this.logger.error(`Todo query failed: code=${prisma.code} target=${prisma.target}`);
      throw new InternalServerErrorException("Could not complete the todo operation");
    }
  }

  private ownedWrite<T>(write: () => Promise<T>): Promise<T> {
    return this.guarded(write, true);
  }

  async getStats(userId: string) {
    return this.guarded(() => this.repository.getStats(userId));
  }

  async getCategories(userId: string) {
    return this.guarded(() => this.repository.getCategories(userId));
  }

  async getTags(userId: string) {
    return this.guarded(() => this.repository.getTags(userId));
  }

  async search(userId: string, query?: string, ctx?: TodoSpecContext) {
    if (!query || query.trim().length < 2) {
      throw new BadRequestException(
        "Search query must be at least 2 characters long",
      );
    }

    return this.findAll(userId, { search: query.trim() }, ctx);
  }

  async getOverdue(userId: string, ctx?: TodoSpecContext) {
    return this.findAll(userId, { overdue: "true" }, ctx);
  }

  async getUpcoming(userId: string, days: number = 7, ctx?: TodoSpecContext) {
    const fromDate = new Date();
    const toDate = new Date();
    toDate.setDate(toDate.getDate() + days);

    return this.findAll(userId, {
      dueDateFrom: fromDate.toISOString(),
      dueDateTo: toDate.toISOString(),
      completed: "false",
    }, ctx);
  }
}
