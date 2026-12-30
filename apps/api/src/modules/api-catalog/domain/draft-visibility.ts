export interface DraftVisibility {
  userId: string;
  teamIds: string[];
  hasManagePermission: boolean;
}

export interface DraftVisibilitySubject {
  lifecycle_status: string;
  created_by: string | null | undefined;
  team_id: string | null | undefined;
}

/** Always returns a real array of non-empty strings (fails closed). */
export function normalizeTeamIds(teamIds: unknown): string[] {
  if (!Array.isArray(teamIds)) return [];
  return teamIds.filter(
    (id): id is string => typeof id === "string" && id.length > 0,
  );
}

/**
 * A draft API is visible to its creator, to members of the API's team (any of
 * the caller's teams) and to API Catalog managers. Other states: everyone.
 */
export function canSeeDraft(
  spec: DraftVisibilitySubject,
  visibility: DraftVisibility,
): boolean {
  if (spec.lifecycle_status !== "draft") return true;
  if (visibility.hasManagePermission === true) return true;
  if (!!visibility.userId && spec.created_by === visibility.userId) return true;
  const teamIds = normalizeTeamIds(visibility.teamIds);
  return !!spec.team_id && teamIds.includes(spec.team_id);
}
