# SPDX-License-Identifier: Elastic-2.0
"""``projects`` tool: projects, apps (repositories) and project KPIs."""

from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional

from pydantic import Field, model_validator

from allye_mcp.application.formatters.projects import (
    format_app_line,
    format_overview,
    format_project_detail,
    format_project_line,
    format_resolve,
)
from allye_mcp.application.presenters import text, with_team_line
from allye_mcp.application.tool_base import (
    MarkdownStr,
    normalize_markdown_newlines,
    resolve_team_id,
)
from allye_mcp.application.tools._projects_base import (
    PERMISSIONS_NOTE,
    ProjectsActionTool,
    team_of,
)
from allye_mcp.application.tools._projects_errors import (
    error_text,
    explain_projects_error,
)
from allye_mcp.application.tools._projects_types import (
    AppRef,
    PagedRequest,
    ProjectKeyStr,
    ProjectRef,
    ProjectResolveRequest,
    ProjectsRequestBase,
    ProjectStatus,
    TeamFilterStr,
    TeamOwnerStr,
    check_clear,
    require_any_field,
)
from allye_mcp.domain.projects import ProjectService, strip_repository_url
from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.context import AppContext


class ProjectListRequest(PagedRequest):
    action: Literal["project_list"]
    team_id: TeamFilterStr = None
    status: ProjectStatus = "active"
    query: Optional[str] = Field(default=None, max_length=200)


class ProjectGetRequest(ProjectsRequestBase):
    action: Literal["project_get"]
    project: ProjectRef


class ProjectCreateRequest(ProjectsRequestBase):
    action: Literal["project_create"]
    team_id: TeamOwnerStr = None
    name: str = Field(min_length=1, max_length=120)
    key: ProjectKeyStr
    description: Optional[MarkdownStr] = None


class ProjectUpdateRequest(ProjectsRequestBase):
    action: Literal["project_update"]
    project: ProjectRef
    name: Optional[str] = Field(default=None, min_length=1, max_length=120)
    description: Optional[MarkdownStr] = None
    clear: Optional[List[Literal["description"]]] = Field(
        default=None, description="Fields to unset (sent as null)."
    )

    @model_validator(mode="after")
    def _one_field(self) -> "ProjectUpdateRequest":
        require_any_field(self, ("name", "description", "clear"), "project_update")
        check_clear(self)
        return self


class ProjectOverviewRequest(ProjectsRequestBase):
    action: Literal["project_overview"]
    project: ProjectRef


class AppListRequest(ProjectsRequestBase):
    action: Literal["app_list"]
    project: ProjectRef
    include_archived: bool = False


class _AppFields(ProjectsRequestBase):
    repository_url: Optional[str] = Field(default=None, max_length=500)
    default_branch: Optional[str] = Field(default=None, max_length=120)
    description: Optional[str] = Field(default=None, max_length=2000)


class AppCreateRequest(_AppFields):
    action: Literal["app_create"]
    project: ProjectRef
    name: str = Field(min_length=1, max_length=120)


class AppUpdateRequest(_AppFields):
    action: Literal["app_update"]
    project: ProjectRef
    app: AppRef
    name: Optional[str] = Field(default=None, min_length=1, max_length=120)
    clear: Optional[
        List[Literal["repository_url", "default_branch", "description"]]
    ] = Field(default=None, description="Fields to unset (sent as null).")

    @model_validator(mode="after")
    def _one_field(self) -> "AppUpdateRequest":
        require_any_field(
            self,
            ("name", "repository_url", "default_branch", "description", "clear"),
            "app_update",
        )
        check_clear(self)
        return self


class AppArchiveRequest(ProjectsRequestBase):
    action: Literal["app_archive"]
    project: ProjectRef
    app: AppRef


class AppUnarchiveRequest(ProjectsRequestBase):
    action: Literal["app_unarchive"]
    project: ProjectRef
    app: AppRef


_APP_FIELDS = {"name", "repository_url", "default_branch", "description"}


class ProjectsTool(ProjectsActionTool):
    name = "projects"
    description = f"""Projects: the top level of the Projects module (Project → Epic → Spec → Task).
A project belongs to one team, has a short KEY (e.g. ALY) used as the prefix of all
epic/spec/task keys, and groups Apps (repositories).

Actions:
- project_list / project_get / project_overview: read projects, apps and KPIs.
- project_create / project_update: create or edit a project (KEY is immutable after create).
- app_list / app_create / app_update: manage the repositories (apps) of a project.
- app_archive / app_unarchive: hide an app that is no longer used (it disappears from
  app_list unless include_archived=true; existing spec links are kept). Archived apps
  cannot be added to specs.
- project_resolve: project/app/team of a repository URL.

Use `project` with the KEY (ALY) or the UUID; `app` with the app name or UUID. Epics,
specs and tasks live in the `epics`, `specs` and `tasks` tools. Nothing can be deleted:
archive apps with app_archive; projects are archived from the web app.

{PERMISSIONS_NOTE}
"""
    request_models = {
        "project_list": ProjectListRequest,
        "project_get": ProjectGetRequest,
        "project_create": ProjectCreateRequest,
        "project_update": ProjectUpdateRequest,
        "project_overview": ProjectOverviewRequest,
        "app_list": AppListRequest,
        "app_create": AppCreateRequest,
        "app_update": AppUpdateRequest,
        "app_archive": AppArchiveRequest,
        "app_unarchive": AppUnarchiveRequest,
        "project_resolve": ProjectResolveRequest,
    }

    def __init__(self, context: AppContext):
        self._service = ProjectService(context.api_client, context.logger)

    async def _handle_project_list(self, req: ProjectListRequest, ctx: AppContext):
        # Filter only by an explicit team, never the default ([D-12]).
        page = await self._service.list(
            team_id=req.team_id,
            status=req.status,
            query=req.query,
            limit=req.limit,
            offset=req.offset,
        )
        if not page.items:
            return text(
                f"No {req.status} projects found.\n"
                "Next: projects.project_create name=... key=..."
            )
        lines = [f"Projects ({len(page.items)} of {page.total})"]
        lines += [format_project_line(project) for project in page.items]
        return text("\n".join(lines))

    async def _handle_project_get(self, req: ProjectGetRequest, ctx: AppContext):
        project = await self._service.get(req.project, team_id=team_of(req, ctx))
        return text(format_project_detail(project))

    async def _handle_project_create(self, req: ProjectCreateRequest, ctx: AppContext):
        team = await resolve_team_id(ctx, req.team_id)
        payload: Dict[str, Any] = {"team_id": team.id, "name": req.name, "key": req.key}
        if req.description is not None:
            payload["description"] = normalize_markdown_newlines(req.description)
        # The team travels in the body only ([BR-01]).
        project = await self._service.create(payload)
        key = project.get("key", req.key)
        body = (
            f"Project created: {key} {project.get('name', req.name)}\n"
            f"id: {project.get('id')}\n"
            f"Next: projects.app_create project={key} name=<repository>"
        )
        # The API's team; the team sent in the body if the API omits it.
        return text(with_team_line(body, project.get("team") or team))

    async def _handle_project_update(self, req: ProjectUpdateRequest, ctx: AppContext):
        fields = req.model_dump(include={"name", "description"}, exclude_none=True)
        if "description" in fields:
            fields["description"] = normalize_markdown_newlines(fields["description"])
        fields.update({name: None for name in req.clear or []})
        project = await self._service.update(
            req.project, fields, team_id=team_of(req, ctx)
        )
        body = f"Project updated: {format_project_line(project)}"
        return text(with_team_line(body, project.get("team")))

    async def _handle_project_overview(
        self, req: ProjectOverviewRequest, ctx: AppContext
    ):
        overview = await self._service.overview(req.project, team_id=team_of(req, ctx))
        return text(format_overview(req.project, overview))

    async def _handle_app_list(self, req: AppListRequest, ctx: AppContext):
        apps = await self._service.list_apps(
            req.project,
            include_archived=req.include_archived,
            team_id=team_of(req, ctx),
        )
        if not apps:
            hint = "" if req.include_archived else " (archived apps hidden)"
            return text(
                f"No apps in {req.project}{hint}.\n"
                f"Next: projects.app_create project={req.project} name=<repository>"
            )
        lines = [f"Apps of {req.project} ({len(apps)})"]
        lines += [format_app_line(app) for app in apps]
        return text("\n".join(lines))

    async def _handle_app_create(self, req: AppCreateRequest, ctx: AppContext):
        payload = req.model_dump(include=_APP_FIELDS, exclude_none=True)
        app = await self._service.create_app(
            req.project, payload, team_id=team_of(req, ctx)
        )
        return text(
            f"App created: {app.get('name', req.name)} (id {app.get('id')})\n"
            f"{format_app_line(app)}"
        )

    async def _handle_app_update(self, req: AppUpdateRequest, ctx: AppContext):
        payload = req.model_dump(include=_APP_FIELDS, exclude_none=True)
        payload.update({name: None for name in req.clear or []})
        app = await self._service.update_app(
            req.project, req.app, payload, team_id=team_of(req, ctx)
        )
        return text(f"App updated: {format_app_line(app)}")

    async def _handle_app_archive(self, req: AppArchiveRequest, ctx: AppContext):
        app = await self._service.archive_app(
            req.project, req.app, team_id=team_of(req, ctx)
        )
        return text(
            f"App archived: {app.get('name', req.app)} "
            "(spec links kept; hidden from app_list)"
        )

    async def _handle_app_unarchive(self, req: AppUnarchiveRequest, ctx: AppContext):
        app = await self._service.unarchive_app(
            req.project, req.app, team_id=team_of(req, ctx)
        )
        return text(f"App unarchived: {app.get('name', req.app)}")

    async def _handle_project_resolve(
        self, req: ProjectResolveRequest, ctx: AppContext
    ):
        # Userinfo, query and fragment never leave the MCP; the API validates.
        url = strip_repository_url(req.repository_url)
        try:
            result = await self._service.resolve(url)
        except AllyeApiError as exc:
            if exc.code != "INVALID_REPOSITORY_URL":
                raise
            return error_text(
                explain_projects_error(exc, action=req.action)
                + "\nNext: pass a clone URL such as https://host/org/repo or "
                "git@host:org/repo."
            )
        return text(format_resolve(result))


__all__ = ["ProjectsTool"]
