import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service';
import { POSITION_GAP } from './todo-items.repository';
import { TODO_LOCK_TRANSACTION_OPTIONS } from './todo-transaction-options.js';
import type { PositionedItem, TodoPositionStore } from '../todo-position.service.js';

type TodoRow = Record<string, any> & PositionedItem;

const ORDER_ASC = [{ position: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }];

/**
 * The owner's todos as one ordered list (ALY-145 D-05), read and written through one transaction handle. Every
 * query pins `user_id`, so another user's id is simply not found. Neighbour lookups are keyset queries on the
 * global order (position ASC NULLS LAST, id); OR groups sit under AND, never beside `user_id`.
 */
class TodoPositionScope implements TodoPositionStore {
  constructor(
    private readonly tx: any,
    private readonly userId: string,
  ) {}

  find(id: string): Promise<TodoRow | null> {
    return this.tx.todoItem.findFirst({ where: { id, user_id: this.userId } });
  }

  successorOf(item: PositionedItem, excludeId: string): Promise<TodoRow | null> {
    const after =
      item.position === null
        ? [{ position: null, id: { gt: item.id } }]
        : [{ position: { gt: item.position } }, { position: item.position, id: { gt: item.id } }, { position: null }];
    return this.tx.todoItem.findFirst({
      where: { user_id: this.userId, id: { not: excludeId }, AND: [{ OR: after }] },
      orderBy: ORDER_ASC,
    });
  }

  predecessorOf(item: PositionedItem, excludeId: string): Promise<TodoRow | null> {
    if (item.position === null) {
      // NULL rows come last: the predecessor is the NULL row with the next lower id, else the last numbered row
      return this.tx.todoItem.findFirst({
        where: {
          user_id: this.userId,
          id: { not: excludeId },
          AND: [{ OR: [{ position: { not: null } }, { position: null, id: { lt: item.id } }] }],
        },
        orderBy: [{ position: { sort: 'desc', nulls: 'first' } }, { id: 'desc' }],
      });
    }
    return this.tx.todoItem.findFirst({
      where: {
        user_id: this.userId,
        id: { not: excludeId },
        AND: [{ OR: [{ position: { lt: item.position } }, { position: item.position, id: { lt: item.id } }] }],
      },
      orderBy: [{ position: 'desc' }, { id: 'desc' }],
    });
  }

  /**
   * ONE statement for the whole owner list (bounded by the 10000-todo cap): row_number() over the global order,
   * 65536 apart, written only where the value changes (IS DISTINCT FROM keeps NULLs and equal rows out).
   */
  renumber(): Promise<number> {
    return this.tx.$executeRaw`
      UPDATE todo_items t
         SET position = (ranked.rn * ${POSITION_GAP})::int
        FROM (SELECT id, row_number() OVER (ORDER BY position ASC NULLS LAST, id ASC) AS rn
                FROM todo_items WHERE user_id = ${this.userId}) ranked
       WHERE t.id = ranked.id AND t.user_id = ${this.userId}
         AND t.position IS DISTINCT FROM (ranked.rn * ${POSITION_GAP})::int`;
  }

  setPosition(id: string, position: number): Promise<TodoRow> {
    return this.tx.todoItem.update({ where: { id, user_id: this.userId }, data: { position, updated_at: new Date() } });
  }

  async checklistCounts(id: string): Promise<{ total: number; done: number }> {
    const rows: Array<{ total: number; done: number }> = await this.tx.$queryRaw`
      SELECT count(*)::int AS total, (count(*) FILTER (WHERE done))::int AS done
        FROM todo_checklist_items WHERE user_id = ${this.userId} AND todo_id = ${id}`;
    return { total: Number(rows[0]?.total ?? 0), done: Number(rows[0]?.done ?? 0) };
  }
}

@Injectable()
export class TodoPositionRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Runs `work` in one transaction that takes the per-owner advisory lock FIRST, the same key create and the
   * backfill use (`pg_advisory_xact_lock(hashtextextended(user_id, 0))`), so concurrent moves of one owner
   * serialize before any neighbour is read.
   */
  async withTodoScope<R>(userId: string, work: (store: TodoPositionStore) => Promise<R>): Promise<R> {
    return this.prisma.$transaction(async (tx: any) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 0))`;
      return work(new TodoPositionScope(tx, userId));
    }, TODO_LOCK_TRANSACTION_OPTIONS);
  }
}
