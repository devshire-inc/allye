import type { Task } from "@/types/projects.types";

// Pure model of the Me view (ALY-187, BR-03): the "unblocks" index, the choice of the current tasks and the
// "· you" blockers. No hooks, no request: the inputs are the loaded lane pages.

/** MY TASKS NOW shows at most this many tasks (board: three chips). */
export const TASKS_NOW_MAX = 3;

/**
 * Derived (audit `unblocks`): for each of MY task keys, the keys of the blocked tasks that list it in `blocked_by`.
 * A blocker that is not mine is never a key here. Pure; the blocked page is one page, so this is a lower bound.
 */
export function unblocksIndex(mine: readonly Pick<Task, "key">[], blocked: readonly Pick<Task, "key" | "blocked_by">[]): Map<string, string[]> {
  const own = new Set(mine.map((task) => task.key));
  const out = new Map<string, string[]>();
  for (const task of blocked) {
    for (const blocker of task.blocked_by ?? []) {
      if (!own.has(blocker.key) || blocker.key === task.key) continue;
      const list = out.get(blocker.key) ?? [];
      if (!list.includes(task.key)) list.push(task.key);
      out.set(blocker.key, list);
    }
  }
  return out;
}

const NOW_RANK: Record<string, number> = { in_progress: 0, todo: 2, in_review: 3 };

/**
 * The current tasks: in progress first, then the ones that unblock another task, then todo, then in review; the
 * API order is kept inside a rank. Done and cancelled never appear. Pure; never mutates the input.
 */
export function currentTasks(mine: readonly Task[], unblocks: ReadonlyMap<string, string[]>, max = TASKS_NOW_MAX): Task[] {
  const rank = (task: Task) => (task.status === "in_progress" ? 0 : unblocks.has(task.key) ? 1 : (NOW_RANK[task.status] ?? 9));
  return mine
    .filter((task) => task.status in NOW_RANK)
    .map((task, index) => ({ task, index }))
    .sort((a, b) => rank(a.task) - rank(b.task) || a.index - b.index)
    .slice(0, max)
    .map((entry) => entry.task);
}
