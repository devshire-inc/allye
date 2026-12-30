import { Injectable, InternalServerErrorException, Logger, Optional } from '@nestjs/common';
import { validationFailed } from '../../common/http/api-error.js';
import { TodoStatus } from './dto/create-todo-item.dto.js';
import { MoveTodoDto } from './dto/move-todo.dto.js';
import { TodoPositionRepository } from './infrastructure/todo-position.repository.js';
import { MAX_POSITION, POSITION_GAP } from './infrastructure/todo-items.repository';
import { TodoDomainError, prismaErrorSummary, todoNotFound } from './todo-errors.js';
import { specFor, toTodoResource, TodoRow } from './todo-items.mapper.js';
import { failClosedSpecContext, TodoSpecContext, TodoSpecLinkResolver } from './todo-spec-link.resolver.js';

/**
 * Manual order (ALY-145 D-05, BR-03). Positions are integers with gaps of 65536 in the owner's single global
 * order (every todo of the owner, NULL positions last, ties by id). The algorithm is split in three so the
 * checklist move (ALY-145.5) can reuse it scoped to a todo: `computePlacement` is pure gap arithmetic,
 * `placeInScope` is the generic move over a `PositionStore` (the scope: which list, which owner), and
 * `TodoPositionService` binds the store of the owner's todos.
 */

/** One member of an ordered list: its id and its position (null = not numbered yet, sorts last). */
export interface PositionedItem {
  id: string;
  position: number | null;
}

/** A neighbour as seen by the arithmetic: `null` is the edge of the list, `{ position: null }` a NULL-position row. */
export type PlacementBound = { position: number | null } | null;

export type Placement = { position: number } | { renumber: true };

/**
 * Where to put an item between `lower` and `upper` (either may be the list edge). A NULL-position neighbour or no
 * integer strictly between the two bounds answers `{ renumber: true }`: the caller renumbers, re-reads the
 * neighbours and asks again.
 */
export function computePlacement(lower: PlacementBound, upper: PlacementBound): Placement {
  if (lower === null && upper === null) return { position: POSITION_GAP };
  if (lower === null) {
    if (upper!.position === null) return { renumber: true };
    const position = Math.floor(upper!.position / 2);
    return position >= 1 && position < upper!.position ? { position } : { renumber: true };
  }
  if (lower.position === null) return { renumber: true };
  if (upper === null) {
    const position = lower.position + POSITION_GAP;
    return position <= MAX_POSITION ? { position } : { renumber: true };
  }
  if (upper.position === null) return { renumber: true };
  const position = Math.floor((lower.position + upper.position) / 2);
  return position > lower.position && position < upper.position ? { position } : { renumber: true };
}

/**
 * The scope abstraction: one ordered list of one owner, read and written inside one transaction that already holds
 * the owner's lock. Every method is bound to that owner/scope; a foreign id behaves like an unknown one.
 */
export interface PositionStore<T extends PositionedItem> {
  find(id: string): Promise<T | null>;
  /** The item right after `item` in the list, skipping `excludeId` (the item being moved). */
  successorOf(item: PositionedItem, excludeId: string): Promise<PositionedItem | null>;
  /** The item right before `item` in the list, skipping `excludeId`. */
  predecessorOf(item: PositionedItem, excludeId: string): Promise<PositionedItem | null>;
  /** One statement: positions become 65536 steps in the current order; returns the rows actually written. */
  renumber(): Promise<number>;
  setPosition(id: string, position: number): Promise<T>;
}

export interface PlacementHooks<T> {
  /** The error for a missing item or neighbour; identical for both so the failing id is never revealed. */
  notFound(): Error;
  /** Throws when the item may not be moved (closed todos). */
  assertMovable?(item: T): void;
}

export interface PlacementResult<T> {
  item: T;
  renumbered: boolean;
  /** Rows written by the renumber statement, 0 when none ran. */
  renumberedRows: number;
}

const compareInOrder = (a: PositionedItem, b: PositionedItem): number => {
  if (a.position === null && b.position === null) return a.id < b.id ? -1 : 1;
  if (a.position === null) return 1;
  if (b.position === null) return -1;
  return a.position - b.position || (a.id < b.id ? -1 : 1);
};

/**
 * Moves `movedId` next to `beforeId` / `afterId` (at least one; the caller validated the shape). Neighbours are
 * resolved against the store at call time (the true successor / predecessor), never trusted from the client, so a
 * stale client only gets a valid place. Must run under the scope's lock.
 */
export async function placeInScope<T extends PositionedItem>(
  store: PositionStore<T>,
  movedId: string,
  neighbours: { beforeId?: string; afterId?: string },
  hooks: PlacementHooks<T>,
): Promise<PlacementResult<T>> {
  const moved = await store.find(movedId);
  if (!moved) throw hooks.notFound();
  hooks.assertMovable?.(moved);

  const anchor = async (id: string): Promise<PositionedItem> => (await store.find(id)) ?? Promise.reject(hooks.notFound());
  const bounds = async (): Promise<[PlacementBound, PlacementBound]> => {
    const after = neighbours.afterId ? await anchor(neighbours.afterId) : null;
    const before = neighbours.beforeId ? await anchor(neighbours.beforeId) : null;
    if (after && before) {
      const [lower, upper] = compareInOrder(after, before) <= 0 ? [after, before] : [before, after];
      return [lower, upper];
    }
    if (after) return [after, await store.successorOf(after, movedId)];
    return [await store.predecessorOf(before!, movedId), before];
  };

  let renumberedRows = 0;
  let renumbered = false;
  let placement = computePlacement(...(await bounds()));
  if ('renumber' in placement) {
    renumberedRows = await store.renumber();
    renumbered = true;
    placement = computePlacement(...(await bounds()));
    if ('renumber' in placement) throw new Error('no room to place the item after renumbering');
  }
  return { item: await store.setPosition(movedId, placement.position), renumbered, renumberedRows };
}

/** What the todo scope adds to the generic store: the checklist counts the views also report. */
export interface TodoPositionStore extends PositionStore<TodoRow & PositionedItem> {
  checklistCounts(id: string): Promise<{ total: number; done: number }>;
}

@Injectable()
export class TodoPositionService {
  private readonly logger = new Logger(TodoPositionService.name);

  constructor(
    private readonly repository: TodoPositionRepository,
    @Optional() private readonly specs?: TodoSpecLinkResolver,
  ) {}

  /**
   * POST :id/move. Closed neighbours are accepted as anchors (they have a position in the global order); a closed
   * todo being moved is 409 TODO_CLOSED (D-10). Unknown, foreign and foreign-neighbour ids are the one 404.
   */
  async move(userId: string, id: string, dto: MoveTodoDto, ctx?: TodoSpecContext): Promise<{ todo: TodoRow; renumbered: boolean }> {
    assertNeighbours(id, dto);
    try {
      const { result, counts } = await this.repository.withTodoScope(userId, async (store: TodoPositionStore) => {
        const placed = await placeInScope(store, id, dto, {
          notFound: todoNotFound,
          assertMovable: (todo) => {
            if (todo.status === TodoStatus.COMPLETED || todo.status === TodoStatus.CANCELLED) {
              throw new TodoDomainError('TODO_CLOSED', 'Reopen the todo before moving it.');
            }
          },
        });
        return { result: placed, counts: await store.checklistCounts(id) };
      });
      if (result.renumbered) {
        this.logger.log(`todo order renumbered: user=${userId} todo=${id} rows_written=${result.renumberedRows}`);
      }
      // the linked spec is resolved for the request context after the move, outside the owner's lock (D-06)
      const resolved =
        typeof result.item.spec_id === 'string' && this.specs
          ? await this.specs.resolveForRead(ctx ?? failClosedSpecContext(userId), [result.item.spec_id])
          : new Map();
      const todo = toTodoResource(
        { ...result.item, checklist_total: counts.total, checklist_done: counts.done },
        { spec: specFor(result.item, resolved) },
      );
      return { todo, renumbered: result.renumbered };
    } catch (error) {
      const prisma = prismaErrorSummary(error);
      if (prisma === null) throw error;
      // the todo vanished between the lookup and the write (or its FK did): the same 404 as an unknown id
      if (prisma.code === 'P2025' || prisma.code === 'P2003') throw todoNotFound();
      this.logger.error(`Todo move failed: code=${prisma.code} target=${prisma.target}`);
      throw new InternalServerErrorException('Could not complete the todo operation');
    }
  }
}

/**
 * At least one neighbour, never the moved item itself, never the same id twice (all 400, decided from ids alone).
 * Shared by the todo move and the checklist move.
 */
export function assertNeighbours(id: string, dto: { beforeId?: string; afterId?: string }): void {
  const { beforeId, afterId } = dto;
  if (beforeId === undefined && afterId === undefined) {
    throw validationFailed([{ field: 'afterId', constraints: ['neighbour'], messages: ['beforeId or afterId is required'] }]);
  }
  if (beforeId !== undefined && beforeId === afterId) {
    throw validationFailed([{ field: 'afterId', constraints: ['neighbour'], messages: ['beforeId and afterId must differ'] }]);
  }
  for (const [field, value] of [['beforeId', beforeId], ['afterId', afterId]] as const) {
    if (value !== undefined && value === id) {
      throw validationFailed([{ field, constraints: ['neighbour'], messages: [`${field} must not be the todo being moved`] }]);
    }
  }
}
