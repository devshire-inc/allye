import { Inject, Injectable, InternalServerErrorException, Logger, Optional } from '@nestjs/common';
import { validationFailed } from '../../common/http/api-error.js';
import { CreateChecklistItemDto, UpdateChecklistItemDto } from './dto/checklist-item.dto.js';
import { MoveTodoDto } from './dto/move-todo.dto.js';
import { ChecklistScope, TodoChecklistRepository } from './infrastructure/todo-checklist.repository.js';
import { SystemTodoClock, TODO_CLOCK, TodoClock } from './todo-clock.js';
import { TodoDomainError, checklistItemNotFound, prismaErrorSummary, todoNotFound } from './todo-errors.js';
import { toChecklistItemResource } from './todo-items.mapper.js';
import { assertNeighbours, computePlacement, placeInScope } from './todo-position.service.js';

export const MAX_CHECKLIST_ITEMS_PER_TODO = 50;
export const MAX_CHECKLIST_ITEMS_PER_USER = 20000;

/**
 * Checklist of a todo (ALY-145 BR-04, AC-08..10). Every write runs in one transaction that takes the owner's
 * advisory lock first (caps and positions cannot race). Decisions:
 * - writes on a CLOSED todo are allowed, and closing a todo never changes item states;
 * - every write bumps the parent todo's updated_at, so the views `version` changes;
 * - deleting a todo leaves no rows through the FK cascade; no code here deletes by todo (ciOnly proof);
 * - the item text is never logged: failures log the Prisma code and target only.
 */
@Injectable()
export class TodoChecklistService {
  private readonly logger = new Logger(TodoChecklistService.name);
  private readonly clock: TodoClock;

  constructor(
    private readonly repository: TodoChecklistRepository,
    @Optional() @Inject(TODO_CLOCK) clock?: TodoClock,
  ) {
    this.clock = clock ?? new SystemTodoClock();
  }

  async create(userId: string, todoId: string, dto: CreateChecklistItemDto) {
    return this.write(userId, todoId, async (scope) => {
      if ((await scope.countInTodo()) >= MAX_CHECKLIST_ITEMS_PER_TODO) {
        throw new TodoDomainError('CHECKLIST_LIMIT_REACHED', `A todo can have at most ${MAX_CHECKLIST_ITEMS_PER_TODO} checklist items.`);
      }
      if ((await scope.countForUser()) >= MAX_CHECKLIST_ITEMS_PER_USER) {
        throw new TodoDomainError('CHECKLIST_LIMIT_REACHED', `You reached the limit of ${MAX_CHECKLIST_ITEMS_PER_USER} checklist items.`);
      }
      const item = await scope.create(dto.text, await this.appendPosition(scope));
      await scope.touchTodo();
      return toChecklistItemResource(item);
    });
  }

  async update(userId: string, todoId: string, itemId: string, dto: UpdateChecklistItemDto) {
    if (dto.text === undefined && dto.done === undefined) {
      throw validationFailed([{ field: 'text', constraints: ['atLeastOne'], messages: ['text or done is required'] }]);
    }
    return this.write(userId, todoId, async (scope) => {
      const stored = await scope.find(itemId);
      if (!stored) throw checklistItemNotFound();
      const data: { text?: string; done?: boolean; done_at?: Date | null } = {};
      if (dto.text !== undefined) data.text = dto.text;
      if (dto.done !== undefined) {
        data.done = dto.done;
        // an explicit value is retry-safe: marking an already done item keeps its original done_at
        data.done_at = dto.done ? (stored.done && stored.done_at ? stored.done_at : this.clock.now()) : null;
      }
      const item = await scope.update(itemId, data);
      await scope.touchTodo();
      return toChecklistItemResource(item);
    });
  }

  async remove(userId: string, todoId: string, itemId: string): Promise<void> {
    await this.write(userId, todoId, async (scope) => {
      if ((await scope.delete(itemId)) === 0) throw checklistItemNotFound();
      await scope.touchTodo();
    });
  }

  /** `order` is the full ordered list of item ids of the todo after the move. */
  async move(userId: string, todoId: string, itemId: string, dto: MoveTodoDto) {
    assertNeighbours(itemId, dto);
    return this.write(userId, todoId, async (scope) => {
      const placed = await placeInScope(scope, itemId, dto, { notFound: checklistItemNotFound });
      await scope.touchTodo();
      const order = (await scope.list()).map((row) => row.id);
      return { item: toChecklistItemResource(placed.item), order, renumbered: placed.renumbered };
    });
  }

  /** One owner-scoped read of the whole ordered list, for GET :id; the parent todo was already looked up. */
  async list(userId: string, todoId: string) {
    try {
      return (await this.repository.list(userId, todoId)).map(toChecklistItemResource);
    } catch (error) {
      throw this.mapFailure(error);
    }
  }

  /** Last position + 65536; past the maximum the list is renumbered first (same arithmetic as the todo move). */
  private async appendPosition(scope: ChecklistScope): Promise<number> {
    const bound = async () => {
      const last = await scope.lastPosition();
      return last === null ? null : { position: last };
    };
    let placement = computePlacement(await bound(), null);
    if ('renumber' in placement) {
      await scope.renumber();
      placement = computePlacement(await bound(), null);
      if ('renumber' in placement) throw new Error('no room to append the checklist item after renumbering');
    }
    return placement.position;
  }

  /** Lock first, then the owner-scoped todo lookup (unknown and foreign todo are the one TODO_NOT_FOUND). */
  private async write<R>(userId: string, todoId: string, work: (scope: ChecklistScope) => Promise<R>): Promise<R> {
    try {
      return await this.repository.withChecklistScope(userId, todoId, async (scope) => {
        if (!(await scope.todoExists())) throw todoNotFound();
        return work(scope);
      });
    } catch (error) {
      throw this.mapFailure(error);
    }
  }

  private mapFailure(error: unknown): unknown {
    const prisma = prismaErrorSummary(error);
    if (prisma === null) return error;
    // P2003: the parent todo is gone (FK on todo_id); P2025: the item is gone. Same 404s as the unknown ids.
    if (prisma.code === 'P2003') return todoNotFound();
    if (prisma.code === 'P2025') return checklistItemNotFound();
    this.logger.error(`Checklist operation failed: code=${prisma.code} target=${prisma.target}`);
    return new InternalServerErrorException('Could not complete the todo operation');
  }
}
