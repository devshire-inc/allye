# SPDX-License-Identifier: Elastic-2.0
"""Narrow Skills library and document-editor MCP surface."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Annotated, Any, Dict, Literal, Optional, Type, Union, cast

from pydantic import ConfigDict, Field, model_validator

from allye_mcp.application.formatters.skill import (
    _format_library_revision,
    _format_library_skill,
)
from allye_mcp.application.presenters import entity_team, landing_team, text, with_team
from allye_mcp.application.tool_base import (
    DescriptionStr,
    MarkdownStr,
    ResolvedTeam,
    TitleStr,
    Tool,
    ToolRequest,
    UUIDStr,
    normalize_markdown_newlines,
    resolve_team_id,
)
from allye_mcp.domain.skills import (
    InternalSkillCategory,
    InternalSkillFilters,
    InternalSkillScope,
    SkillService,
)
from allye_mcp.infrastructure.context import AppContext

RevisionIDStr = Annotated[
    str,
    Field(
        min_length=1,
        max_length=100,
        pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]*$",
        description="Revision ID (UUID or opaque API identifier; path separators are forbidden).",
    ),
]

LibrarySkillAction = Literal[
    "skill_list",
    "skill_get",
    "skill_create",
    "skill_update",
    "skill_delete",
    "skill_list_revisions",
    "skill_restore_revision",
]


class LibrarySkillRequest(ToolRequest):
    model_config = ConfigDict(extra="forbid")

    team_id: Optional[UUIDStr] = Field(
        default=None,
        description="Optional team context. An explicit value overrides the selected team.",
    )


class SkillListRequest(LibrarySkillRequest):
    action: Literal["skill_list"]
    scope: Optional[InternalSkillScope] = Field(
        default=None, description="Filter by personal, team, or organization scope."
    )
    category: Optional[InternalSkillCategory] = None
    query: Optional[str] = Field(default=None, max_length=500)
    limit: int = Field(default=20, ge=1, le=100)
    offset: int = Field(default=0, ge=0)


class SkillGetRequest(LibrarySkillRequest):
    action: Literal["skill_get"]
    skill_id: UUIDStr


class SkillCreateRequest(LibrarySkillRequest):
    action: Literal["skill_create"]
    name: TitleStr
    content: MarkdownStr
    scope: InternalSkillScope
    description: Optional[DescriptionStr] = None
    category: InternalSkillCategory = "other"


class SkillUpdateRequest(LibrarySkillRequest):
    action: Literal["skill_update"]
    skill_id: UUIDStr
    name: Optional[TitleStr] = None
    description: Optional[DescriptionStr] = None
    content: Optional[MarkdownStr] = None
    category: Optional[InternalSkillCategory] = None

    @model_validator(mode="after")
    def require_document_change(self) -> "SkillUpdateRequest":
        if not any(
            getattr(self, field) is not None
            for field in ("name", "description", "content", "category")
        ):
            raise ValueError(
                "skill_update requires name, description, content, or category"
            )
        return self


class SkillDeleteRequest(LibrarySkillRequest):
    action: Literal["skill_delete"]
    skill_id: UUIDStr


class SkillListRevisionsRequest(LibrarySkillRequest):
    action: Literal["skill_list_revisions"]
    skill_id: UUIDStr


class SkillRestoreRevisionRequest(LibrarySkillRequest):
    action: Literal["skill_restore_revision"]
    skill_id: UUIDStr
    revision_id: RevisionIDStr


LibrarySkillPayload = Union[
    SkillListRequest,
    SkillGetRequest,
    SkillCreateRequest,
    SkillUpdateRequest,
    SkillDeleteRequest,
    SkillListRevisionsRequest,
    SkillRestoreRevisionRequest,
]

_REQUEST_MODELS: Dict[str, Type[LibrarySkillRequest]] = {
    "skill_list": SkillListRequest,
    "skill_get": SkillGetRequest,
    "skill_create": SkillCreateRequest,
    "skill_update": SkillUpdateRequest,
    "skill_delete": SkillDeleteRequest,
    "skill_list_revisions": SkillListRevisionsRequest,
    "skill_restore_revision": SkillRestoreRevisionRequest,
}


# Writes that resolve their team per call ([BR-02]); personal creates excepted.
_TEAM_WRITES = (
    SkillCreateRequest,
    SkillUpdateRequest,
    SkillDeleteRequest,
    SkillRestoreRevisionRequest,
)


def _landing(
    skill: Any,
    team: Optional[ResolvedTeam],
    context: AppContext,
    *,
    need_team_and_scope: bool = False,
) -> Any:
    """The team a write's skill landed in ([D-21]).

    None when no team was sent (personal and organization creates), and when
    the response does not confirm a team-scoped skill: ``scope=team`` or a
    team on it (both for a trashed skill).
    """
    if team is None or not isinstance(skill, Mapping):
        return None
    has_team = entity_team(skill) is not None
    team_scope = skill.get("scope") == "team"
    known = has_team and team_scope if need_team_and_scope else has_team or team_scope
    if not known:
        return None
    return landing_team(skill, team, context.user_teams or [])


class LibrarySkillsTool(Tool):
    """Default Skills tool: an authorized library of editable documents."""

    name = "skills"
    description = """List and edit the caller's authorized Skills library.

Available actions:
- `skill_list`: list the latest authorized documents.
- `skill_get`: read one document and its current revision.
- `skill_create`: create a personal, team, or organization document.
- `skill_update`: save document fields.
- `skill_delete`: move a document to the non-destructive trash.
- `skill_list_revisions`: view simple revision history.
- `skill_restore_revision`: copy a historical revision into a new current revision.

The Allye API owns authorization and returns permission, not-found, and revision-conflict errors. Use `team_id` only to select team context; it does not grant access.
"""
    request_model = LibrarySkillRequest

    def __init__(self, context: AppContext):
        self._service = SkillService(context.api_client, context.logger)

    def schema(self) -> dict:
        return {
            "name": self.name,
            "description": self.description,
            "inputSchema": {
                "type": "object",
                "oneOf": [
                    request_model.model_json_schema()
                    for request_model in _REQUEST_MODELS.values()
                ],
            },
        }

    async def execute(self, raw_arguments: dict, context: AppContext):
        arguments = raw_arguments or {}
        action = arguments.get("action")
        request_model = _REQUEST_MODELS.get(action) if isinstance(action, str) else None
        if request_model is None:
            choices = ", ".join(_REQUEST_MODELS)
            raise ValueError(f"Unsupported Skills action. Use one of: {choices}")
        payload = request_model.model_validate(arguments)
        return await self.run(payload, context)

    async def run(self, payload: ToolRequest, context: AppContext):
        request = cast(LibrarySkillPayload, payload)
        # Reads and personal creates send only an explicit team ([BR-11]);
        # every other write resolves the team per call ([BR-02]).
        team_id: Optional[str] = request.team_id
        # The team a write sends, echoed on its response ([BR-10]); writes
        # that send no resolved team show none.
        team: Optional[ResolvedTeam] = None
        if isinstance(request, _TEAM_WRITES) and not (
            isinstance(request, SkillCreateRequest) and request.scope != "team"
        ):
            team = await resolve_team_id(context, request.team_id)
            team_id = team.id

        if isinstance(request, SkillListRequest):
            page = await self._service.skill_library_list(
                InternalSkillFilters(
                    scope=request.scope,
                    category=request.category,
                    query=request.query,
                    limit=request.limit,
                    offset=request.offset,
                ),
                team_id=team_id,
            )
            skills = page.get("data", [])
            if not skills:
                return text("No skills found.")
            total = page.get("total", len(skills))
            rendered = "\n\n".join(_format_library_skill(skill) for skill in skills)
            return text(f"Skills ({len(skills)} of {total})\n\n{rendered}")

        if isinstance(request, SkillGetRequest):
            skill = await self._service.skill_get(request.skill_id, team_id=team_id)
            return text(
                _format_library_skill(skill, header="Skill document", show_content=True)
            )

        if isinstance(request, SkillCreateRequest):
            skill = await self._service.skill_create(
                {
                    "scope": request.scope,
                    "name": request.name,
                    "description": request.description,
                    "content": normalize_markdown_newlines(request.content),
                    "category": request.category,
                },
                team_id=team_id,
            )
            return with_team(
                text(
                    _format_library_skill(
                        skill, header="Skill created", show_content=True
                    )
                ),
                # scope=team is in the payload: the landing team is known.
                (
                    landing_team(skill, team, context.user_teams or [])
                    if team is not None
                    else None
                ),
            )

        if isinstance(request, SkillUpdateRequest):
            fields = request.model_dump(
                include={"name", "description", "content", "category"},
                exclude_unset=True,
                exclude_none=True,
            )
            if "content" in fields:
                fields["content"] = normalize_markdown_newlines(fields["content"])
            skill = await self._service.skill_library_update(
                request.skill_id, fields, team_id=team_id
            )
            return with_team(
                text(
                    _format_library_skill(
                        skill, header="Skill saved", show_content=True
                    )
                ),
                _landing(skill, team, context),
            )

        if isinstance(request, SkillDeleteRequest):
            trashed = await self._service.skill_trash(request.skill_id, team_id=team_id)
            skill_id = trashed.get("id") or request.skill_id
            return with_team(
                text(f"Skill moved to trash\n\nID: {skill_id}"),
                _landing(trashed, team, context, need_team_and_scope=True),
            )

        if isinstance(request, SkillListRevisionsRequest):
            revisions = await self._service.skill_list_revisions(
                request.skill_id, team_id=team_id
            )
            if not revisions:
                return text("No revisions found.")
            rendered = "\n\n".join(
                _format_library_revision(revision) for revision in revisions
            )
            return text(f"Skill revisions\n\n{rendered}")

        if isinstance(request, SkillRestoreRevisionRequest):
            skill = await self._service.skill_restore_revision(
                request.skill_id,
                request.revision_id,
                team_id=team_id,
            )
            return with_team(
                text(
                    _format_library_skill(
                        skill,
                        header="Restored as a new revision",
                        show_content=True,
                    )
                ),
                _landing(skill, team, context),
            )

        raise ValueError(f"Unsupported Skills payload: {type(request).__name__}")


__all__ = [
    "LibrarySkillAction",
    "LibrarySkillRequest",
    "LibrarySkillsTool",
    "RevisionIDStr",
    "SkillCreateRequest",
    "SkillDeleteRequest",
    "SkillGetRequest",
    "SkillListRequest",
    "SkillListRevisionsRequest",
    "SkillRestoreRevisionRequest",
    "SkillUpdateRequest",
]
