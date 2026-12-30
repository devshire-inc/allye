# SPDX-License-Identifier: Elastic-2.0
"""``epics`` tool: lightweight groupings of specs with a calculated status."""

from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional

from pydantic import Field, model_validator

from allye_mcp.application.formatters.projects import (
    format_epic_detail,
    format_epic_line,
    project_ref,
)
from allye_mcp.application.presenters import text, with_team_line
from allye_mcp.application.tool_base import MarkdownStr, normalize_markdown_newlines
from allye_mcp.application.tools._projects_base import (
    PERMISSIONS_NOTE,
    ProjectsActionTool,
    team_of,
)
from allye_mcp.application.tools._projects_types import (
    EpicRef,
    EpicStatus,
    PagedRequest,
    ProjectRef,
    ProjectsRequestBase,
    TransitionNoteRequest,
    check_clear,
    require_any_field,
)
from allye_mcp.domain.projects import EpicService
from allye_mcp.infrastructure.context import AppContext


class EpicListRequest(PagedRequest):
    action: Literal["epic_list"]
    project: ProjectRef
    status: Optional[EpicStatus] = None


class EpicGetRequest(ProjectsRequestBase):
    action: Literal["epic_get"]
    epic: EpicRef
    include_description: bool = True


class EpicCreateRequest(ProjectsRequestBase):
    action: Literal["epic_create"]
    project: ProjectRef
    title: str = Field(min_length=1, max_length=300)
    description: Optional[MarkdownStr] = None


class EpicUpdateRequest(ProjectsRequestBase):
    action: Literal["epic_update"]
    epic: EpicRef
    title: Optional[str] = Field(default=None, min_length=1, max_length=300)
    description: Optional[MarkdownStr] = None
    position: Optional[int] = Field(default=None, ge=0)
    clear: Optional[List[Literal["description"]]] = Field(
        default=None, description="Fields to unset (sent as null)."
    )

    @model_validator(mode="after")
    def _one_field(self) -> "EpicUpdateRequest":
        require_any_field(
            self, ("title", "description", "position", "clear"), "epic_update"
        )
        check_clear(self)
        return self


class EpicCancelRequest(TransitionNoteRequest):
    action: Literal["epic_cancel"]
    epic: EpicRef


class EpicReopenRequest(TransitionNoteRequest):
    action: Literal["epic_reopen"]
    epic: EpicRef


class EpicsTool(ProjectsActionTool):
    name = "epics"
    description = f"""Epics: lightweight groupings of specs inside a project (goal, scope, out of scope,
success metrics). An epic has no assignee or due date and its status is CALCULATED from
its specs (planned → in_progress → done); the only manual transitions are epic_cancel
and epic_reopen (reactivates a cancelled epic; status is recalculated). Cancelling an
epic does not cancel its specs.

Actions: epic_list, epic_get, epic_create, epic_update, epic_cancel, epic_reopen.
Description: goal, scope, out of scope, success metrics. Detailed rules belong in
specs (specs tool), never in the epic. Use `epic` with the key (ALY-3) or UUID.
Nothing can be deleted: use epic_cancel. epic_cancel/epic_reopen take an optional note
as `reason` or `comment` (aliases).

{PERMISSIONS_NOTE}
"""
    request_models = {
        "epic_list": EpicListRequest,
        "epic_get": EpicGetRequest,
        "epic_create": EpicCreateRequest,
        "epic_update": EpicUpdateRequest,
        "epic_cancel": EpicCancelRequest,
        "epic_reopen": EpicReopenRequest,
    }

    def __init__(self, context: AppContext):
        self._service = EpicService(context.api_client, context.logger)

    async def _handle_epic_list(self, req: EpicListRequest, ctx: AppContext):
        page = await self._service.list(
            req.project,
            status=req.status,
            limit=req.limit,
            offset=req.offset,
            team_id=team_of(req, ctx),
        )
        if not page.items:
            return text(
                f"No epics in {req.project}.\n"
                f"Next: epics.epic_create project={req.project} title=..."
            )
        lines = [f"Epics of {req.project} ({len(page.items)} of {page.total})"]
        lines += [format_epic_line(epic) for epic in page.items]
        return text("\n".join(lines))

    async def _handle_epic_get(self, req: EpicGetRequest, ctx: AppContext):
        epic = await self._service.get(req.epic, team_id=team_of(req, ctx))
        return text(
            format_epic_detail(epic, include_description=req.include_description)
        )

    async def _handle_epic_create(self, req: EpicCreateRequest, ctx: AppContext):
        payload: Dict[str, Any] = {"project_id": req.project, "title": req.title}
        if req.description is not None:
            payload["description"] = normalize_markdown_newlines(req.description)
        epic = await self._service.create(payload, team_id=team_of(req, ctx))
        key = epic.get("key", "?")
        body = (
            f"Epic created: {format_epic_line(epic)}\n"
            f"Next: specs.spec_create project={project_ref(epic) or req.project} "
            f"epic={key} title=... "
            "type=..."
        )
        return text(with_team_line(body, epic.get("team")))

    async def _handle_epic_update(self, req: EpicUpdateRequest, ctx: AppContext):
        fields = req.model_dump(
            include={"title", "description", "position"}, exclude_none=True
        )
        if "description" in fields:
            fields["description"] = normalize_markdown_newlines(fields["description"])
        fields.update({name: None for name in req.clear or []})
        epic = await self._service.update(req.epic, fields, team_id=team_of(req, ctx))
        body = f"Epic updated: {format_epic_line(epic)}"
        return text(with_team_line(body, epic.get("team")))

    async def _handle_epic_cancel(self, req: EpicCancelRequest, ctx: AppContext):
        result = await self._service.cancel(
            req.epic, reason=req.note, team_id=team_of(req, ctx)
        )
        epic = result.get("epic") if isinstance(result.get("epic"), dict) else result
        key = epic.get("key", req.epic)
        lines = [f"Epic {key} cancelled."]
        warnings = result.get("warnings") or {}
        open_specs = [
            s for s in warnings.get("open_specs") or [] if isinstance(s, dict)
        ]
        if open_specs:
            lines.append(
                "Warning: these specs stay active (not cancelled automatically):"
            )
            lines += [
                f"  {s.get('key')} [{s.get('status')}] {s.get('title', '')}".rstrip()
                for s in open_specs
            ]
            lines.append(
                f"Next: specs.spec_cancel spec={open_specs[0].get('key')} "
                "(only if the user wants them cancelled too)"
            )
        return text(with_team_line("\n".join(lines), epic.get("team")))

    async def _handle_epic_reopen(self, req: EpicReopenRequest, ctx: AppContext):
        epic = await self._service.reopen(
            req.epic, reason=req.note, team_id=team_of(req, ctx)
        )
        body = (
            f"Epic {epic.get('key', req.epic)} reopened → {epic.get('status')} "
            "(calculated from specs)."
        )
        return text(with_team_line(body, epic.get("team")))


__all__ = ["EpicsTool"]
