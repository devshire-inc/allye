# SPDX-License-Identifier: Elastic-2.0
"""Common behaviour of the four Projects tools."""

from __future__ import annotations

from typing import Any, Dict, Optional

from allye_mcp.application.action_tool import ActionTool
from allye_mcp.application.tool_base import ToolResponse
from allye_mcp.application.tools._projects_errors import (
    error_text,
    explain_projects_error,
)
from allye_mcp.application.tools._projects_types import is_uuid
from allye_mcp.domain._service_base import run_in_context
from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.context import AppContext
from allye_mcp.infrastructure.request_context import get_request_principal

PERMISSIONS_NOTE = (
    "Permissions: reading needs projects:select; creating needs projects:insert; "
    "editing and EVERY transition needs projects:update in the project's team. "
    "There are no author/assignee rules: any member with projects:update can run "
    "any transition. Missing permission: MISSING_PERMISSION or MCP_FORBIDDEN."
)

_SUBJECT_FIELDS = ("task", "spec", "epic", "app", "project")


class ProjectsInputError(Exception):
    """A request the tool cannot send (e.g. ``'me'`` could not be resolved)."""


class ProjectsActionTool(ActionTool):
    """ActionTool that converts Projects API errors into actionable text.

    ``McpHttpError`` (403/401/503) is never caught: it must escape the tool
    envelope for OAuth/grant semantics.
    """

    async def execute(
        self, raw_arguments: Dict[str, Any], context: AppContext
    ) -> ToolResponse:
        payload = self.parse(raw_arguments)
        try:
            return await self.run(payload, context)
        except ProjectsInputError as exc:
            return error_text(f"Error: {exc}")
        except AllyeApiError as exc:
            return error_text(
                explain_projects_error(
                    exc,
                    action=str(getattr(payload, "action", "")),
                    subject=subject_of(payload),
                    teams=getattr(context, "user_teams", None),
                )
            )


def subject_of(payload: Any) -> Optional[str]:
    for field in _SUBJECT_FIELDS:
        value = getattr(payload, field, None)
        if isinstance(value, str) and value:
            return value
    return None


async def current_user_id(context: AppContext) -> str:
    """UUID of the caller: the MCP grant's subject, else ``/auth/profile``."""
    principal = get_request_principal()
    if principal is not None and is_uuid(principal.user_id):
        return principal.user_id
    try:
        profile = await run_in_context(context.api_client.get_profile)
    except AllyeApiError:
        profile = None
    if isinstance(profile, dict) and isinstance(profile.get("data"), dict):
        profile = profile["data"]
    user = (profile or {}).get("user") if isinstance(profile, dict) else None
    user_id = user.get("id") if isinstance(user, dict) else None
    if is_uuid(user_id):
        return str(user_id)
    raise ProjectsInputError(
        "could not resolve 'me' to your user id; pass your user UUID "
        "(shown by the initialize tool) instead."
    )


async def resolve_me(value: Optional[str], context: AppContext) -> Optional[str]:
    """Return ``value`` with ``'me'`` replaced by the caller's UUID."""
    if value == "me":
        return await current_user_id(context)
    return value


def team_of(payload: Any, context: AppContext) -> Optional[str]:
    """Team context of a project-entity call: always ``None`` ([BR-01]).

    Projects, epics, specs and tasks are authorized by membership in the
    entity's team, so no team is ever sent; an explicit ``team_id`` is
    ignored.
    """
    return None


__all__ = [
    "PERMISSIONS_NOTE",
    "ProjectsActionTool",
    "ProjectsInputError",
    "current_user_id",
    "resolve_me",
    "subject_of",
    "team_of",
]
