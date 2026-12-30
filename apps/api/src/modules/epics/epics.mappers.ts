import { Epic, EpicStatus } from "@prisma/client";
import { EpicProgress } from "./domain/epic-status.js";
import { TeamLabel, toTeamLabel } from "../projects/projects.mappers.js";

/** API plan §6.2 `Epic`. */
export interface EpicResponse {
  id: string;
  project_id: string;
  /** Team of the epic's project (ALY-15 BR-05). */
  team: TeamLabel;
  key: string;
  title: string;
  description: string | null;
  status: EpicStatus;
  position: number;
  progress: EpicProgress;
  created_by: string;
  created_at: Date;
  updated_at: Date;
  cancelled_at: Date | null;
}

export function toEpicResponse(epic: Epic, progress: EpicProgress, team: TeamLabel): EpicResponse {
  return {
    id: epic.id,
    project_id: epic.project_id,
    team: toTeamLabel(team),
    key: epic.key,
    title: epic.title,
    description: epic.description,
    status: epic.status,
    position: epic.position,
    progress,
    created_by: epic.created_by,
    created_at: epic.created_at,
    updated_at: epic.updated_at,
    cancelled_at: epic.cancelled_at,
  };
}
