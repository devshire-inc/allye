import { Injectable } from "@nestjs/common";
import { ActivityEntityType, ActivityEventType, Project, ProjectApp } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import { ProjectsRepository } from "./infrastructure/projects.repository.js";
import { ProjectAccessService } from "./shared/project-access.service.js";
import { ProjectActivityRecorder, RecordedActivityBatch } from "./shared/project-activity.recorder.js";
import { ProjectEventsPublisher } from "./shared/project-events.publisher.js";
import { ProjectsRequestContext } from "./shared/projects-request-context.js";
import { domainError, invalidRepositoryUrl, notFound } from "./shared/projects-errors.js";
import { isUniqueViolation } from "./shared/prisma-errors.js";
import { normalizeRepositoryUrl, withoutUrlCredentials } from "./shared/repository-url.js";
import { CreateProjectAppDto } from "./dto/create-project-app.dto.js";
import { UpdateProjectAppDto } from "./dto/update-project-app.dto.js";
import { ProjectAppWithTeamResponse, TeamLabel, toProjectAppWithTeamResponse } from "./projects.mappers.js";

type AppChangeAction = "created" | "updated" | "archived" | "unarchived";

/** The address to store, without credentials; one that cannot be read is refused, never saved as empty (ALY-368). */
function storableRepositoryUrl(input: string | null | undefined): string | null {
  const url = withoutUrlCredentials(input);
  if (url === null && input) throw invalidRepositoryUrl();
  return url;
}

/**
 * Project apps (repositories). No delete (D-21): apps are created, edited and archived (D-32).
 * Archiving keeps existing spec↔app links.
 */
@Injectable()
export class ProjectAppsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: ProjectsRepository,
    private readonly access: ProjectAccessService,
    private readonly activity: ProjectActivityRecorder,
    private readonly events: ProjectEventsPublisher,
  ) {}

  async list(ctx: ProjectsRequestContext, projectIdOrKey: string, includeArchived = false): Promise<ProjectAppWithTeamResponse[]> {
    const project = await this.access.loadProjectOrFail(null, ctx.tenantId, projectIdOrKey);
    await this.access.assertCanRead(ctx, project, { entity: "project", idOrKey: projectIdOrKey });
    const apps = await this.repository.listApps(project.id, includeArchived);
    if (apps.length === 0) return [];
    const team = await this.loadTeam(ctx, project);
    return apps.map((app) => toProjectAppWithTeamResponse(app, team));
  }

  async create(ctx: ProjectsRequestContext, projectIdOrKey: string, dto: CreateProjectAppDto): Promise<ProjectAppWithTeamResponse> {
    const project = await this.access.loadProjectOrFail(null, ctx.tenantId, projectIdOrKey);
    await this.access.assertCanCreate(ctx, project.team_id, { entity: "project", idOrKey: projectIdOrKey });
    this.access.assertNotArchived(project);

    const name = dto.name.trim();
    const repositoryUrl = storableRepositoryUrl(dto.repository_url);
    if (await this.repository.findAppByName(project.id, name)) throw this.nameTaken(project, name);

    let batch: RecordedActivityBatch | null = null;
    let app: ProjectApp;
    try {
      app = await this.prisma.$transaction(async (tx) => {
        const createdApp = await this.repository.createApp(tx, {
          tenant_id: ctx.tenantId,
          project_id: project.id,
          name,
          repository_url: repositoryUrl,
          repository_url_normalized: normalizeRepositoryUrl(dto.repository_url),
          default_branch: dto.default_branch ?? null,
          description: dto.description ?? null,
        });
        batch = await this.activity.recordInTx(tx, this.activityBase(ctx, project), [
          {
            event_type: ActivityEventType.app_linked,
            field: "apps",
            new_value: name,
            metadata: { app_id: createdApp.id, app_name: name, action: "app_created" },
          },
        ]);
        return createdApp;
      });
    } catch (error) {
      if (isUniqueViolation(error, "name")) throw this.nameTaken(project, name);
      throw error;
    }

    this.publish(ctx, project, app, "created");
    this.events.publishActivity(ctx, project.team_id, batch);
    return toProjectAppWithTeamResponse(app, await this.loadTeam(ctx, project));
  }

  /** PATCH is allowed on archived apps (metadata only). */
  async update(
    ctx: ProjectsRequestContext,
    projectIdOrKey: string,
    appIdOrName: string,
    dto: UpdateProjectAppDto,
  ): Promise<ProjectAppWithTeamResponse> {
    const project = await this.access.loadProjectOrFail(null, ctx.tenantId, projectIdOrKey);
    await this.access.assertCanWrite(ctx, project, { entity: "project", idOrKey: projectIdOrKey });
    this.access.assertNotArchived(project);
    const app = await this.loadAppOrFail(project, appIdOrName);

    const data: Partial<
      Pick<ProjectApp, "name" | "repository_url" | "repository_url_normalized" | "default_branch" | "description">
    > = {};
    if (dto.name !== undefined && dto.name.trim() !== app.name) {
      const name = dto.name.trim();
      if (await this.repository.findAppByName(project.id, name, app.id)) throw this.nameTaken(project, name);
      data.name = name;
    }
    if (dto.repository_url !== undefined) {
      data.repository_url = storableRepositoryUrl(dto.repository_url);
      data.repository_url_normalized = normalizeRepositoryUrl(dto.repository_url);
    }
    if (dto.default_branch !== undefined) data.default_branch = dto.default_branch ?? null;
    if (dto.description !== undefined) data.description = dto.description ?? null;
    if (Object.keys(data).length === 0) return toProjectAppWithTeamResponse(app, await this.loadTeam(ctx, project));

    let updated: ProjectApp;
    try {
      updated = await this.repository.updateApp(this.prisma, app.id, data);
    } catch (error) {
      if (isUniqueViolation(error, "name")) throw this.nameTaken(project, data.name ?? app.name);
      throw error;
    }
    this.publish(ctx, project, updated, "updated");
    return toProjectAppWithTeamResponse(updated, await this.loadTeam(ctx, project));
  }

  archive(ctx: ProjectsRequestContext, projectIdOrKey: string, appIdOrName: string): Promise<ProjectAppWithTeamResponse> {
    return this.setArchived(ctx, projectIdOrKey, appIdOrName, true);
  }

  unarchive(ctx: ProjectsRequestContext, projectIdOrKey: string, appIdOrName: string): Promise<ProjectAppWithTeamResponse> {
    return this.setArchived(ctx, projectIdOrKey, appIdOrName, false);
  }

  /** Idempotent (D-32): already in the requested state → app returned unchanged, no event. */
  private async setArchived(
    ctx: ProjectsRequestContext,
    projectIdOrKey: string,
    appIdOrName: string,
    archived: boolean,
  ): Promise<ProjectAppWithTeamResponse> {
    const project = await this.access.loadProjectOrFail(null, ctx.tenantId, projectIdOrKey);
    await this.access.assertCanWrite(ctx, project, { entity: "project", idOrKey: projectIdOrKey });
    this.access.assertNotArchived(project);
    const app = await this.loadAppOrFail(project, appIdOrName);
    if ((app.archived_at !== null) === archived) return toProjectAppWithTeamResponse(app, await this.loadTeam(ctx, project));

    const action = archived ? "app_archived" : "app_unarchived";
    let batch: RecordedActivityBatch | null = null;
    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await this.repository.updateApp(tx, app.id, { archived_at: archived ? new Date() : null });
      batch = await this.activity.recordInTx(tx, this.activityBase(ctx, project), [
        {
          event_type: ActivityEventType.status_changed,
          field: "app_status",
          old_value: archived ? "active" : "archived",
          new_value: archived ? "archived" : "active",
          metadata: { app_id: app.id, app_name: app.name, action },
        },
      ]);
      return result;
    });

    this.publish(ctx, project, updated, archived ? "archived" : "unarchived");
    this.events.publishActivity(ctx, project.team_id, batch);
    return toProjectAppWithTeamResponse(updated, await this.loadTeam(ctx, project));
  }

  /** The project's team label, loaded once per request (never per app, D-11). */
  private loadTeam(ctx: ProjectsRequestContext, project: Project): Promise<TeamLabel> {
    return this.repository.findTeamLabel(ctx.tenantId, project.team_id);
  }

  private async loadAppOrFail(project: Project, appIdOrName: string): Promise<ProjectApp> {
    const app = await this.repository.findApp(project.id, appIdOrName);
    if (!app) throw notFound("project_app", appIdOrName);
    return app;
  }

  private publish(ctx: ProjectsRequestContext, project: Project, app: ProjectApp, action: AppChangeAction): void {
    this.events.publish(ctx, project.team_id, "project_app.changed", {
      id: app.id,
      key: project.key,
      project_id: project.id,
      name: app.name,
      archived_at: app.archived_at,
      action,
    });
  }

  private activityBase(ctx: ProjectsRequestContext, project: Project) {
    return {
      tenantId: ctx.tenantId,
      teamId: project.team_id,
      userId: ctx.userId,
      entityType: ActivityEntityType.project,
      entityId: project.id,
      source: ctx.source,
    };
  }

  private nameTaken(project: Project, name: string) {
    return domainError("PROJECT_APP_NAME_TAKEN", `project ${project.key} already has an app named "${name}"`, {
      name,
    });
  }
}
