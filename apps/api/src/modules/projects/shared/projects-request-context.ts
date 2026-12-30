/** "migration" was written only by the retired Work Items → Projects migration; existing rows keep it. */
export type ProjectsSource = "web" | "mcp" | "migration";

/**
 * Per-request context passed from Projects/Epics controllers to services.
 * `teamId` is the caller's ACTIVE team (req.user.teamId); `teamIds` are all the caller's teams.
 * Authorization uses `teamIds` (membership, ALY-15 D-03); `teamId` is only the default target for creation.
 */
export interface ProjectsRequestContext {
  tenantId: string;
  userId: string;
  teamId: string | null;
  teamIds: string[];
  source: ProjectsSource;
}

/** "mcp" when the request reached the API through MCP delegation, otherwise "web". */
export function resolveSource(req: any): ProjectsSource {
  return req?.user?.isMcpDelegation === true ? "mcp" : "web";
}

export function buildProjectsContext(req: any): ProjectsRequestContext {
  const user = req?.user ?? {};
  const teamIds: string[] = Array.isArray(user.teamIds)
    ? user.teamIds
    : user.teamId
      ? [user.teamId]
      : [];
  return {
    tenantId: user.tenantId,
    userId: user.userId,
    teamId: user.teamId ?? null,
    teamIds,
    source: resolveSource(req),
  };
}
