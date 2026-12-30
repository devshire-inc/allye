import { TodoStatus } from './dto/create-todo-item.dto.js';

/**
 * The ONE mapping from a status write to `closed_at` / `completed_at` (ALY-144 BR-04, D-05, AC-11). Create,
 * `PATCH :id` (when it carries a status) and `PATCH :id/status` all go through it, so the Logbook order
 * (`closed_at`) cannot depend on which endpoint changed the status.
 *
 *  - completed: closed_at and completed_at = now; cancelled: closed_at = now, completed_at cleared
 *    (completed -> cancelled therefore moves closed_at to now and clears completed_at);
 *  - pending / in_progress: both cleared;
 *  - the same status re-sent (completed -> completed, cancelled -> cancelled): nothing changes, so a retry
 *    never moves the close time.
 */
export interface TodoStatusColumns {
  closed_at?: Date | null;
  completed_at?: Date | null;
}

const isClosed = (status: TodoStatus) => status === TodoStatus.COMPLETED || status === TodoStatus.CANCELLED;

/**
 * @param current  the stored status, or null on create
 * @param next     the status being written, undefined when the request carries none (no change)
 */
export function resolveStatusWrite(
  current: TodoStatus | null,
  next: TodoStatus | undefined,
  now: Date,
): TodoStatusColumns {
  if (next === undefined) return {};
  if (current === next && isClosed(next)) return {};
  if (next === TodoStatus.COMPLETED) return { closed_at: now, completed_at: now };
  if (next === TodoStatus.CANCELLED) return { closed_at: now, completed_at: null };
  return { closed_at: null, completed_at: null };
}
