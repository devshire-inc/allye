import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { CursorValue } from '../todo-cursor.js';
import { BuiltListQuery, buildViewCountsQuery, buildViewListQuery, TodoViewSort, ViewListInput } from '../todo-view-query.js';

export interface TodoViewPage {
  rows: Record<string, any>[];
  hasMore: boolean;
  /** Sort tuple of the last row of the page, in cursor form; null for an empty page. */
  lastKey: CursorValue[] | null;
  sort: TodoViewSort;
}

export interface TodoViewCountsRow {
  total: number;
  today_total: number;
  today_now: number;
  today_overdue: number;
  today_later: number;
  upcoming: number;
  someday: number;
  logbook: number;
  closed_today: number | null;
  max_updated_at: string | null;
}

/**
 * Read side of the todo views (ALY-145 D-03, D-04). Raw SQL built by `todo-view-query.ts` as a `Prisma.Sql` (every
 * statement scoped `user_id = $n` to the caller, all values bound); no business logic here.
 */
@Injectable()
export class TodoViewsRepository {
  constructor(private readonly prisma: PrismaService) {}

  private run<T>(query: Prisma.Sql): Promise<T[]> {
    return this.prisma.$queryRaw<T[]>(query);
  }

  /** One page query; checklist counts ride in the same statement, so a page costs one query for any size. */
  async listView(userId: string, input: ViewListInput): Promise<TodoViewPage> {
    const query: BuiltListQuery = buildViewListQuery(userId, input);
    const fetched = await this.run<Record<string, any>>(query.query);
    const hasMore = fetched.length > query.limit;
    const page = hasMore ? fetched.slice(0, query.limit) : fetched;
    const last = page[page.length - 1];
    const lastKey = last ? query.keys.map((_, i) => (last[`_k${i}`] ?? null) as CursorValue) : null;
    return { rows: page, hasMore, lastKey, sort: query.sort };
  }

  async countViews(userId: string, today: string, utcOffset: number | null): Promise<TodoViewCountsRow> {
    const [row] = await this.run<TodoViewCountsRow>(buildViewCountsQuery(userId, today, utcOffset));
    return row;
  }
}
