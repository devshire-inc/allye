import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service';
import type { PositionedItem, PositionStore } from '../todo-position.service.js';
import { TODO_LOCK_TRANSACTION_OPTIONS } from './todo-transaction-options.js';
import type { ChecklistItemRow } from '../todo-items.mapper.js';

export type ChecklistRow = ChecklistItemRow & PositionedItem & { todo_id: string; user_id: string };

const ORDER_ASC = [{ position: 'asc' as const }, { id: 'asc' as const }];

/**
 * One todo's checklist as an ordered list (ALY-145 BR-04), read and written through one transaction handle. EVERY
 * query pins `user_id` AND `todo_id`, so an item of another todo or another user is simply not found. Positions are
 * NOT NULL here (unlike todos), so the keyset neighbours need no NULL branches.
 */
export class ChecklistScope implements PositionStore<ChecklistRow> {
  constructor(
    private readonly tx: any,
    private readonly userId: string,
    private readonly todoId: string,
  ) {}

  private get where() {
    return { user_id: this.userId, todo_id: this.todoId };
  }

  /** The owner-scoped lookup of the parent todo (same shape as the todo module's findOne). */
  async todoExists(): Promise<boolean> {
    return (await this.tx.todoItem.findFirst({ where: { id: this.todoId, user_id: this.userId } })) !== null;
  }

  countInTodo(): Promise<number> {
    return this.tx.todoChecklistItem.count({ where: this.where });
  }

  countForUser(): Promise<number> {
    return this.tx.todoChecklistItem.count({ where: { user_id: this.userId } });
  }

  async lastPosition(): Promise<number | null> {
    const agg = await this.tx.todoChecklistItem.aggregate({ where: this.where, _max: { position: true } });
    return agg._max?.position ?? null;
  }

  create(text: string, position: number): Promise<ChecklistRow> {
    return this.tx.todoChecklistItem.create({ data: { ...this.where, text, position } });
  }

  list(): Promise<ChecklistRow[]> {
    return this.tx.todoChecklistItem.findMany({ where: this.where, orderBy: ORDER_ASC });
  }

  find(id: string): Promise<ChecklistRow | null> {
    return this.tx.todoChecklistItem.findFirst({ where: { id, ...this.where } });
  }

  update(id: string, data: { text?: string; done?: boolean; done_at?: Date | null; position?: number }): Promise<ChecklistRow> {
    return this.tx.todoChecklistItem.update({ where: { id, ...this.where }, data: { ...data, updated_at: new Date() } });
  }

  async delete(id: string): Promise<number> {
    return (await this.tx.todoChecklistItem.deleteMany({ where: { id, ...this.where } })).count;
  }

  /** Bumps the parent todo's updated_at so the views `version` changes; nothing else of the todo is touched. */
  async touchTodo(): Promise<void> {
    await this.tx.todoItem.updateMany({ where: { id: this.todoId, user_id: this.userId }, data: { updated_at: new Date() } });
  }

  successorOf(item: PositionedItem, excludeId: string): Promise<ChecklistRow | null> {
    return this.tx.todoChecklistItem.findFirst({
      where: {
        ...this.where,
        id: { not: excludeId },
        AND: [{ OR: [{ position: { gt: item.position } }, { position: item.position, id: { gt: item.id } }] }],
      },
      orderBy: ORDER_ASC,
    });
  }

  predecessorOf(item: PositionedItem, excludeId: string): Promise<ChecklistRow | null> {
    return this.tx.todoChecklistItem.findFirst({
      where: {
        ...this.where,
        id: { not: excludeId },
        AND: [{ OR: [{ position: { lt: item.position } }, { position: item.position, id: { lt: item.id } }] }],
      },
      orderBy: [{ position: 'desc' }, { id: 'desc' }],
    });
  }

  /** ONE statement for this todo's list (at most 50 rows): row_number() in order, 65536 apart, changed rows only. */
  renumber(): Promise<number> {
    return this.tx.$executeRaw`
      UPDATE todo_checklist_items c
         SET position = (ranked.rn * 65536)::int
        FROM (SELECT id, row_number() OVER (ORDER BY position ASC, id ASC) AS rn
                FROM todo_checklist_items WHERE user_id = ${this.userId} AND todo_id = ${this.todoId}) ranked
       WHERE c.id = ranked.id AND c.user_id = ${this.userId} AND c.todo_id = ${this.todoId}
         AND c.position IS DISTINCT FROM (ranked.rn * 65536)::int`;
  }

  setPosition(id: string, position: number): Promise<ChecklistRow> {
    return this.update(id, { position });
  }
}

@Injectable()
export class TodoChecklistRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Runs `work` in one transaction that takes the per-owner advisory lock FIRST (the key todo create, move and the
   * backfill use), so checklist writes, caps and moves of one owner serialize before anything is read.
   */
  async withChecklistScope<R>(userId: string, todoId: string, work: (scope: ChecklistScope) => Promise<R>): Promise<R> {
    return this.prisma.$transaction(async (tx: any) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 0))`;
      return work(new ChecklistScope(tx, userId, todoId));
    }, TODO_LOCK_TRANSACTION_OPTIONS);
  }

  /** Full ordered checklist of one owned todo (GET :id). */
  list(userId: string, todoId: string): Promise<ChecklistRow[]> {
    return this.prisma.todoChecklistItem.findMany({ where: { user_id: userId, todo_id: todoId }, orderBy: ORDER_ASC });
  }

  /** checklist_total / checklist_done for many todos in ONE grouped query scoped by user_id (list responses). */
  async countsForTodos(userId: string, todoIds: string[]): Promise<Map<string, { total: number; done: number }>> {
    const out = new Map<string, { total: number; done: number }>();
    if (todoIds.length === 0) return out;
    const rows: Array<{ todo_id: string; total: number | bigint; done: number | bigint }> = await this.prisma.$queryRaw`
      SELECT todo_id, count(*)::int AS total, (count(*) FILTER (WHERE done))::int AS done
        FROM todo_checklist_items
       WHERE user_id = ${userId} AND todo_id = ANY(${todoIds}::text[])
       GROUP BY todo_id`;
    for (const r of rows) out.set(r.todo_id, { total: Number(r.total), done: Number(r.done) });
    return out;
  }
}
