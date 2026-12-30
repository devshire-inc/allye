import { dateColumnToDay } from './todo-dates.js';

/**
 * The ONE place that shapes the v2 todo resource (ALY-145 D-04, D-06). It keeps every v1 field under its name,
 * serializes `scheduled_for` as `YYYY-MM-DD`, adds `closed_at`, `position`, `checklist_total`,
 * `checklist_done` and `spec`, and never lets the stored `spec_id` or a query helper column out: what the
 * client learns about a spec is only what the resolver decided (`spec`).
 */
export type TodoSpecView =
  | { state: 'ok'; id: string; key: string; title: string; status: string; project_key: string }
  | { state: 'unavailable' }
  | null;

export type TodoRow = Record<string, any>;

const HIDDEN = /^(spec_id|_k\d+)$/;

export interface TodoResourceExtras {
  /** Resolver result for the row's `spec_id`; absent (or no link) shapes `spec: null`. */
  spec?: TodoSpecView;
}

export function toTodoResource(row: TodoRow, extras: TodoResourceExtras = {}): TodoRow {
  const out: TodoRow = {};
  for (const [key, value] of Object.entries(row)) {
    if (!HIDDEN.test(key)) out[key] = value;
  }
  out.scheduled_for = dateColumnToDay(row.scheduled_for);
  out.closed_at = row.closed_at instanceof Date ? row.closed_at.toISOString() : (row.closed_at ?? null);
  out.position = row.position ?? null;
  out.checklist_total = Number(row.checklist_total ?? 0);
  out.checklist_done = Number(row.checklist_done ?? 0);
  out.spec = extras.spec ?? null;
  return out;
}

/**
 * `spec` for a row from its stored link: no `spec_id` is `null`; otherwise whatever the resolver decided, and
 * `null` when the spec no longer exists. The stored id itself is never used to authorize anything.
 */
export function specFor(row: TodoRow, resolved: ReadonlyMap<string, TodoSpecView>): TodoSpecView {
  return typeof row.spec_id === 'string' ? (resolved.get(row.spec_id) ?? null) : null;
}

/**
 * A v1-shaped row (no checklist counts) with `spec` in place of `spec_id`: used where the response keeps its v1
 * fields and only gains `spec`.
 */
export function withSpec(row: TodoRow, spec: TodoSpecView): TodoRow {
  const { spec_id: _storedLink, ...rest } = row;
  return { ...rest, spec };
}

/** A checklist item as the API returns it (ALY-145 AC-08): never `user_id`, `todo_id` or the audit columns. */
export interface ChecklistItemRow {
  id: string;
  text: string;
  done: boolean;
  done_at: Date | null;
  position: number;
}

export function toChecklistItemResource(row: ChecklistItemRow) {
  return {
    id: row.id,
    text: row.text,
    done: row.done,
    done_at: row.done_at instanceof Date ? row.done_at.toISOString() : (row.done_at ?? null),
    position: row.position,
  };
}
