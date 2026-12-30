import type { ProjectSummary, Task } from "@/types/projects.types";

/** What the Team cards need beyond their lane rows. Plain data, no hooks (the slot is a plain function). */
export interface TeamCardContext {
  /** Client clock when the lanes last changed: ages are relative to it. */
  now: number;
  projects: ReadonlyMap<string, ProjectSummary>;
  /** Blocked tasks of the team (one page): the Needs you list and the Building blocked line. */
  blocked: readonly Task[];
  blockedTotal: number;
  /** In-progress tasks of the team (one page): the Building current-task line. */
  tasksNow: readonly Task[];
  /** Me view only (ALY-187): the signed-in user, to mark their own specs "you". */
  userId?: string;
  /** Me view only: my open tasks, to name a blocker of mine ("· you"). */
  mine?: readonly Task[];
  /** Me view only: Discovery cards show the epic's age (`created_at`, audit: Me only). */
  discoveryAge?: boolean;
}

/** Project key of a row: from the loaded projects page, else the prefix of the row's own key (`ALY-12` -> `ALY`). */
export function projectKeyOf(ctx: TeamCardContext, projectId: string, rowKey: string): string {
  return ctx.projects.get(projectId)?.key ?? rowKey.split("-")[0] ?? rowKey;
}

/** The Team cards' context from the lanes' own queries (blocked and in-progress tasks only once they loaded). */
export function teamCardContext(lanes: {
  projects: { rows: readonly ProjectSummary[] };
  blocked: { status: string; rows: Task[]; total: number };
  tasksNow: { status: string; rows: Task[] };
}): TeamCardContext {
  return {
    now: Date.now(),
    projects: new Map(lanes.projects.rows.map((project) => [project.id, project])),
    blocked: lanes.blocked.status === "success" ? lanes.blocked.rows : [],
    blockedTotal: lanes.blocked.status === "success" ? lanes.blocked.total : 0,
    tasksNow: lanes.tasksNow.status === "success" ? lanes.tasksNow.rows : [],
  };
}
