import { Project, ProjectApp } from "@prisma/client";
import { withoutUrlCredentials } from "./shared/repository-url.js";
import { EMPTY_PROJECT_STATS, ProjectStats } from "./infrastructure/projects.repository.js";

/** `team` label of a project and of its epics, specs and tasks (ALY-15 BR-05, consumed by ALY-16). */
export interface TeamLabel {
  id: string;
  name: string;
  prefix: string;
}

export function toTeamLabel(team: TeamLabel): TeamLabel {
  return { id: team.id, name: team.name, prefix: team.prefix };
}

/** API plan §6.1 `ProjectApp`. */
export interface ProjectAppResponse {
  id: string;
  project_id: string;
  name: string;
  repository_url: string | null;
  default_branch: string | null;
  description: string | null;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** App of the ProjectAppsService routes: carries its project's team (ALY-24 AC-12, BR-05). */
export interface ProjectAppWithTeamResponse extends ProjectAppResponse {
  team: TeamLabel;
}

/** API plan §6.1 `ProjectSummary`. */
export interface ProjectSummaryResponse extends ProjectStats {
  id: string;
  key: string;
  name: string;
  description: string | null;
  status: Project["status"];
  team: TeamLabel;
  created_at: Date;
  updated_at: Date;
}

/** API plan §6.1 `Project` = ProjectSummary + apps (archived included) + created_by. */
export interface ProjectResponse extends ProjectSummaryResponse {
  apps: ProjectAppResponse[];
  created_by: string;
}

export function toProjectAppResponse(app: ProjectApp): ProjectAppResponse {
  return {
    id: app.id,
    project_id: app.project_id,
    name: app.name,
    // A row from before the check on write may hold credentials.
    repository_url: withoutUrlCredentials(app.repository_url),
    default_branch: app.default_branch,
    description: app.description,
    archived_at: app.archived_at,
    created_at: app.created_at,
    updated_at: app.updated_at,
  };
}

export function toProjectAppWithTeamResponse(app: ProjectApp, team: TeamLabel): ProjectAppWithTeamResponse {
  return { ...toProjectAppResponse(app), team: toTeamLabel(team) };
}

export function toProjectSummaryResponse(
  project: Project & { team: TeamLabel },
  stats: ProjectStats = EMPTY_PROJECT_STATS,
): ProjectSummaryResponse {
  return {
    id: project.id,
    key: project.key,
    name: project.name,
    description: project.description,
    status: project.status,
    team: toTeamLabel(project.team),
    specs_count: stats.specs_count,
    specs_total: stats.specs_total,
    specs_done: stats.specs_done,
    specs_done_percent: stats.specs_done_percent,
    tasks_total: stats.tasks_total,
    tasks_done: stats.tasks_done,
    created_at: project.created_at,
    updated_at: project.updated_at,
  };
}

export function toProjectResponse(
  project: Project & { team: TeamLabel; apps: ProjectApp[] },
  stats: ProjectStats = EMPTY_PROJECT_STATS,
): ProjectResponse {
  return {
    ...toProjectSummaryResponse(project, stats),
    apps: project.apps.map(toProjectAppResponse),
    created_by: project.created_by,
  };
}
