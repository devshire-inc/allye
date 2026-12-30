export type TeamSelectionInput = "header" | "team_id_or_header";

export interface TeamSelectionTeam {
  id: string;
  name: string;
  prefix?: string;
}

export interface TeamSelectionRequiredBody {
  code: "TEAM_SELECTION_REQUIRED";
  message: string;
  teams: TeamSelectionTeam[];
  how_to_fix: "send_header" | "send_team_id";
}

const MESSAGES: Record<TeamSelectionInput, string> = {
  header: "You belong to multiple teams. Please specify which team to use by sending the X-Team-Id header.",
  team_id_or_header: "You belong to multiple teams. Please specify which team to use by sending team_id or the X-Team-Id header.",
};

/** Single source of the 422 TEAM_SELECTION_REQUIRED fields (ALY-222 D-04). */
export function teamSelectionRequired(
  teams: ReadonlyArray<TeamSelectionTeam>,
  input: TeamSelectionInput,
): TeamSelectionRequiredBody {
  return {
    code: "TEAM_SELECTION_REQUIRED",
    message: MESSAGES[input],
    teams: teams.map((t) => (t.prefix === undefined ? { id: t.id, name: t.name } : { id: t.id, name: t.name, prefix: t.prefix })),
    how_to_fix: input === "header" ? "send_header" : "send_team_id",
  };
}
