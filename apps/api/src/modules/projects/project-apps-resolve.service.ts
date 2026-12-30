import { Injectable } from "@nestjs/common";
import { ClientModule, ModuleAction } from "@prisma/client";
import { PermissionsService } from "../../access/permissions/permissions.service.js";
import { ProjectsRepository } from "./infrastructure/projects.repository.js";
import { ProjectsRequestContext } from "./shared/projects-request-context.js";
import { invalidRepositoryUrl } from "./shared/projects-errors.js";
import { normalizeRepositoryUrl, stripRepositoryUrlSecrets } from "./shared/repository-url.js";
import { TeamLabel, toTeamLabel } from "./projects.mappers.js";

export type RepositoryResolveStatus = "resolved" | "ambiguous" | "not_found";

/** One project matching a repository URL (D-01). `app` is null when several of its apps share the URL. */
export interface RepositoryResolveMatch {
  project: { id: string; key: string; name: string };
  app: { id: string; name: string; repository_url: string | null; default_branch: string | null } | null;
  team: TeamLabel;
}

/** D-01 `project_resolve` response. `repository_url` is the normalized input (no credentials). */
export interface RepositoryResolveResponse {
  repository_url: string;
  status: RepositoryResolveStatus;
  match: RepositoryResolveMatch | null;
  candidates: RepositoryResolveMatch[];
}

type MatchedApp = Awaited<ReturnType<ProjectsRepository["findAppsByNormalizedUrl"]>>[number];

/**
 * ALY-15 BR-10 / D-01 / D-13: resolves a repository URL to project, app and team.
 * The membership filter (caller's teams, or projects:manage) always applies (D-27, AC-24 e). The raw input is never logged nor echoed (AC-21).
 */
@Injectable()
export class ProjectAppsResolveService {
  constructor(
    private readonly repository: ProjectsRepository,
    private readonly permissions: PermissionsService,
  ) {}

  async resolve(ctx: ProjectsRequestContext, repositoryUrl: string): Promise<RepositoryResolveResponse> {
    const normalized = normalizeRepositoryUrl(repositoryUrl);
    if (normalized === null) throw invalidRepositoryUrl();

    const isManager = await this.permissions.hasPermission(
      ctx.userId,
      ctx.tenantId,
      ClientModule.projects,
      ModuleAction.manage,
    );
    const apps = await this.repository.findAppsByNormalizedUrl(ctx.tenantId, normalized, isManager ? null : ctx.teamIds);

    const byProject = new Map<string, MatchedApp[]>();
    for (const app of apps) {
      const group = byProject.get(app.project.id);
      if (group) group.push(app);
      else byProject.set(app.project.id, [app]);
    }
    const matches = [...byProject.values()].map(toMatch);

    if (matches.length === 0) return { repository_url: normalized, status: "not_found", match: null, candidates: [] };
    if (matches.length === 1) return { repository_url: normalized, status: "resolved", match: matches[0], candidates: [] };
    return { repository_url: normalized, status: "ambiguous", match: null, candidates: matches };
  }
}

function toMatch(apps: MatchedApp[]): RepositoryResolveMatch {
  const { project } = apps[0];
  const app = apps.length === 1 ? apps[0] : null;
  return {
    project: { id: project.id, key: project.key, name: project.name },
    app: app
      ? {
          id: app.id,
          name: app.name,
          // The stored URL may carry credentials; never returned raw.
          repository_url: stripRepositoryUrlSecrets(app.repository_url),
          default_branch: app.default_branch,
        }
      : null,
    team: toTeamLabel(project.team),
  };
}
