import type { ProjectsRequestContext } from "./projects-request-context.js";

/**
 * Explicit `team_id` read filter (ALY-154). Returns the team ids to apply, `"empty"` when the
 * caller is not a member of the requested team (indistinguishable from a team without
 * data, never a 403), or `undefined` when no `team_id` was sent (the caller keeps its default
 * scope; the X-Team-Id header never narrows).
 */
export function resolveTeamFilter(ctx: ProjectsRequestContext, teamId: string | undefined): string[] | "empty" | undefined {
  if (!teamId) return undefined;
  const wanted = teamId.toLowerCase();
  return ctx.teamIds.some((id) => id.toLowerCase() === wanted) ? [wanted] : "empty";
}
