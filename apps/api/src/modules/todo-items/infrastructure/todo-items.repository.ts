import { Injectable } from '@nestjs/common';
import { TodoDomainError } from '../todo-errors.js';
import { PrismaService } from '../../../database/prisma.service';
import { CreateTodoItemDto, TodoStatus, TodoPriority } from '../dto/create-todo-item.dto';
import { UpdateTodoItemDto } from '../dto/update-todo-item.dto';
import { TodoFilterDto } from '../dto/todo-filter.dto';
import { resolveDateWrite, TodoDateColumns } from '../todo-dates.js';
import { resolveStatusWrite, TodoStatusColumns } from '../todo-status-transition.js';

/** Per-user cap of todos (BR-05), manual-order step and the last position before a renumber (D-06). */
export const MAX_TODOS_PER_USER = 10000;
export const POSITION_GAP = 65536;
export const MAX_POSITION = 2_000_000_000;

/** A write DTO plus the resolved link: `spec_id` is set by the service after the spec resolver, never by a client. */
export type TodoWriteData<T> = T & { spec_id?: string | null };

/** Closed ORDER BY maps of the legacy list; nothing from the request is interpolated into them. */
const POSITION_ORDER = [{ position: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }] as const;
const LEGACY_ORDER = [
  { priority: 'desc' },
  { due_date: 'asc' },
  { created_at: 'desc' },
  // stable paging: the manual order (NULL = not numbered yet, last) and the id break ties
  { position: { sort: 'asc', nulls: 'last' } },
  { id: 'asc' },
] as const;

@Injectable()
export class TodoItemsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Creates a todo appended at the end of the owner's manual order (BR-08), enforcing the per-user cap (BR-05).
   * One transaction per create, serialized per user with the advisory lock the post-phase backfill also takes
   * (`pg_advisory_xact_lock(hashtextextended(user_id, 0))`), so the cap, the position and a concurrent backfill
   * cannot race. `dates` are the column values the service resolved (past-date rule applied); without them the
   * DTO's own date fields are resolved here, without the past-date rule.
   */
  async create(
    userId: string,
    createTodoItemDto: TodoWriteData<CreateTodoItemDto>,
    dates?: TodoDateColumns,
    statusColumns?: TodoStatusColumns,
  ) {
    const { dueDate, scheduledFor, specKey: _key, ...data } = createTodoItemDto;
    const columns = dates ?? resolveDateWrite({ dueDate, scheduledFor }, null);
    const closing = statusColumns ?? resolveStatusWrite(null, data.status, new Date());

    return this.prisma.$transaction(async (tx: any) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 0))`;

      const owned = await tx.todoItem.aggregate({
        where: { user_id: userId },
        _count: { _all: true },
        _max: { position: true },
      });
      if (owned._count._all >= MAX_TODOS_PER_USER) {
        throw new TodoDomainError(
          'TODO_LIMIT_REACHED',
          `You reached the limit of ${MAX_TODOS_PER_USER} todos. Delete completed todos to add more.`,
        );
      }

      let position = (owned._max.position ?? 0) + POSITION_GAP;
      if (position > MAX_POSITION) {
        // append overflow: renumber this owner's rows in one statement, then append after the last
        await tx.$executeRaw`
          UPDATE todo_items
             SET position = ranked.rn * ${POSITION_GAP}
            FROM (SELECT id, row_number() OVER (ORDER BY position ASC NULLS LAST, id) AS rn
                    FROM todo_items WHERE user_id = ${userId}) ranked
           WHERE todo_items.id = ranked.id AND todo_items.user_id = ${userId}`;
        position = (owned._count._all + 1) * POSITION_GAP;
      }

      return tx.todoItem.create({
        data: {
          ...data,
          user_id: userId,
          due_date: columns.due_date ?? null,
          scheduled_for: columns.scheduled_for ?? null,
          position,
          ...closing,
        },
      });
    });
  }

  /**
   * `specId` is the id the service resolved from `filters.spec` (never the key): the list then holds only the
   * owner's open todos linked to it. `order=position` is a closed constant ORDER BY; absent keeps the legacy one.
   */
  async findAll(userId: string, filters: TodoFilterDto = {}, specId?: string) {
    const where: any = { user_id: userId };

    // Status filter (supports single value or array)
    if (filters.status) {
      where.status = Array.isArray(filters.status)
        ? filters.status.length === 1
          ? filters.status[0]
          : { in: filters.status }
        : filters.status;
    }

    // Priority filter
    if (filters.priority) {
      where.priority = filters.priority;
    }

    // Category filter
    if (filters.category) {
      where.category = filters.category;
    }

    // Tags filter
    if (filters.tags && filters.tags.length > 0) {
      // new tags are stored lower-case; legacy rows may keep their case, so match the input and its lower-case form
      where.tags = { hasSome: [...new Set([...filters.tags, ...filters.tags.map((t) => t.toLowerCase())])] };
    }

    // Due date filters
    if (filters.dueDateFrom || filters.dueDateTo) {
      where.due_date = {};
      if (filters.dueDateFrom) {
        where.due_date.gte = new Date(filters.dueDateFrom);
      }
      if (filters.dueDateTo) {
        where.due_date.lte = new Date(filters.dueDateTo);
      }
    }

    // Search filter
    if (filters.search) {
      where.OR = [
        { title: { contains: filters.search, mode: 'insensitive' } },
        { content: { contains: filters.search, mode: 'insensitive' } },
      ];
    }

    // Completed filter
    if (filters.completed === 'true') {
      where.status = TodoStatus.COMPLETED;
    } else if (filters.completed === 'false') {
      where.status = { not: TodoStatus.COMPLETED };
    }

    // Overdue filter
    if (filters.overdue === 'true') {
      where.AND = [
        { due_date: { lt: new Date() } },
        { status: { not: TodoStatus.COMPLETED } },
      ];
    }

    // Spec filter: the owner's open todos of one resolved spec (user_id is already pinned above)
    if (specId !== undefined) {
      where.spec_id = specId;
      where.AND = [...(where.AND ?? []), { status: { in: [TodoStatus.PENDING, TodoStatus.IN_PROGRESS] } }];
    }

    // Pagination - ensure values are numbers
    const limit = filters.limit !== undefined ? Number(filters.limit) : 100;
    const offset = filters.offset !== undefined ? Number(filters.offset) : 0;

    return this.prisma.todoItem.findMany({
      where,
      orderBy: filters.order === 'position' ? [...POSITION_ORDER] : [...LEGACY_ORDER],
      take: limit,
      skip: offset,
    });
  }

  async findOne(userId: string, id: string) {
    return this.prisma.todoItem.findFirst({
      where: { id, user_id: userId },
    });
  }

  async update(
    userId: string,
    id: string,
    updateTodoItemDto: TodoWriteData<UpdateTodoItemDto>,
    dates?: TodoDateColumns,
    statusColumns?: TodoStatusColumns,
  ) {
    const { dueDate, scheduledFor, specKey: _key, ...data } = updateTodoItemDto;

    // Só atualizar as colunas de data se o DTO as enviou (resolveDateWrite devolve {} caso contrário)
    const columns = dates ?? resolveDateWrite({ dueDate, scheduledFor }, null);

    // Preparar dados para atualização
    const updateData: any = {
      ...data,
      ...columns,
      // closed_at / completed_at follow the status through the single transition function (BR-04); without the
      // service's resolved columns a status in the DTO is treated as a change from an unknown state
      ...(statusColumns ?? resolveStatusWrite(null, data.status, new Date())),
      updated_at: new Date(),
    };

    return this.prisma.todoItem.update({
      where: { id, user_id: userId },
      data: updateData,
    });
  }

  async updateStatus(userId: string, id: string, status: TodoStatus, statusColumns?: TodoStatusColumns) {
    const data: any = {
      status,
      ...(statusColumns ?? resolveStatusWrite(null, status, new Date())),
      updated_at: new Date(),
    };

    return this.prisma.todoItem.update({
      where: { id, user_id: userId },
      data,
    });
  }

  async updatePriority(userId: string, id: string, priority: TodoPriority) {
    return this.prisma.todoItem.update({
      where: { id, user_id: userId },
      data: { priority, updated_at: new Date() },
    });
  }

  async remove(userId: string, id: string) {
    return this.prisma.todoItem.delete({
      where: { id, user_id: userId },
    });
  }

  async getStats(userId: string) {
    const [total, pending, inProgress, completed, cancelled, overdue] = await Promise.all([
      this.prisma.todoItem.count({ where: { user_id: userId } }),
      this.prisma.todoItem.count({ where: { user_id: userId, status: TodoStatus.PENDING } }),
      this.prisma.todoItem.count({ where: { user_id: userId, status: TodoStatus.IN_PROGRESS } }),
      this.prisma.todoItem.count({ where: { user_id: userId, status: TodoStatus.COMPLETED } }),
      this.prisma.todoItem.count({ where: { user_id: userId, status: TodoStatus.CANCELLED } }),
      this.prisma.todoItem.count({
        where: {
          user_id: userId,
          due_date: { lt: new Date() },
          status: { not: TodoStatus.COMPLETED },
        },
      }),
    ]);

    return {
      total,
      pending,
      inProgress,
      completed,
      cancelled,
      overdue,
      completionRate: total > 0 ? Math.round((completed / total) * 100) : 0,
    };
  }

  async getCategories(userId: string) {
    const categories = await this.prisma.todoItem.findMany({
      where: { user_id: userId, category: { not: null } },
      select: { category: true },
      distinct: ['category'],
    });

    return categories.map((c: any) => c.category).filter(Boolean);
  }

  async getTags(userId: string) {
    const items = await this.prisma.todoItem.findMany({
      where: { user_id: userId },
      select: { tags: true },
    });

    const allTags = items.flatMap((item: any) => item.tags);
    const uniqueTags = [...new Set(allTags)];
    
    return uniqueTags.sort();
  }
}
