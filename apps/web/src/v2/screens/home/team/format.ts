import type { Task } from "@/types/projects.types";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Age as the board writes it: `12m`, `5h`, `2d` (minutes under an hour, hours under a day, else days). */
export function ageLabel(iso: string | null | undefined, now: number): string | null {
  const time = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(time)) return null;
  const diff = Math.max(0, now - time);
  if (diff < HOUR) return `${Math.max(1, Math.floor(diff / MINUTE))}m`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h`;
  return `${Math.floor(diff / DAY)}d`;
}

/** Non-cancelled tasks of a spec: the "N tasks" figure, the 0-task rule and the bar total (BR-03, BR-06, BR-07). */
export function openTaskCount(stats: { total: number; cancelled: number } | undefined): number {
  return Math.max(0, (stats?.total ?? 0) - (stats?.cancelled ?? 0));
}

/**
 * "X waits on Y (status)": the blocked task and its blockers by key and status, never a blocker title (BR-05).
 * In the Me view a blocker that is one of MY tasks (`mine`) also gets its title and "· you" (audit: derivable only there).
 */
export function blockedLine(task: Pick<Task, "key" | "blocked_by">, mine?: readonly Pick<Task, "key" | "title">[]): string {
  const by = (task.blocked_by ?? [])
    .map((b) => {
      const own = mine?.find((m) => m.key === b.key);
      return own ? `${b.key} ${own.title} (${b.status}) · you` : `${b.key} (${b.status})`;
    })
    .join(", ");
  return `${task.key} waits on ${by}`;
}
