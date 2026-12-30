# SPDX-License-Identifier: Elastic-2.0

from __future__ import annotations

import json
from typing import ClassVar, Literal, cast

from pydantic import ConfigDict, Field

from allye_mcp.application.presenters import text
from allye_mcp.application.tool_base import (
    Tool,
    ToolRequest,
    refresh_user_teams,
    resolve_team_id,
)
from allye_mcp.domain._service_base import run_in_context
from allye_mcp.domain.team import match_team_by_name
from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.context import AppContext
from allye_mcp.infrastructure.auth.errors import McpHttpError

# [BR-06] rule text, verbatim.
DEFAULT_TEAM_RULE = (
    "Team follows the project for project, epic, spec and task calls; the "
    "default team is used only to create projects and for memories, todos, "
    "user config, skills and API catalog writes without team_id."
)


async def ensure_teams_loaded(context: AppContext) -> None:
    """Refresh the caller's memberships. Never selects or restores a team."""

    await refresh_user_teams(context)


MY_TEAMS_URI = "allye://my-teams"

TeamAction = Literal[
    "team_help",
    "team_set_default",
    "team_switch",
    "team_list",
    "team_current",
    "team_members",
]


class TeamRequest(ToolRequest):
    model_config = ConfigDict(extra="forbid")
    action: TeamAction = "team_help"
    team_query: str | None = Field(
        default=None,
        max_length=200,
        description=(
            "Exact team name (any letter case), exact team prefix (any letter "
            "case) or team ID. Partial names are not matched; a non-exact "
            "query returns an error with suggestions. REQUIRED for "
            "team_set_default."
        ),
    )


def build_my_teams_resource(context: AppContext) -> dict[str, str]:
    return {
        "uri": MY_TEAMS_URI,
        "mimeType": "application/json",
        "text": json.dumps({"teams": context.user_teams}, ensure_ascii=False, indent=2),
    }


def _format_team_list(context: AppContext, default_id: str | None = None) -> str:
    lines: list[str] = []
    for t in context.user_teams:
        name = str(t.get("name") or "?")
        tid = str(t.get("id") or "?")
        prefix = str(t.get("prefix") or "")
        prefix_str = f" [{prefix}]" if prefix else ""
        is_default = default_id is not None and tid == default_id
        marker = " <- default" if is_default else ""
        icon = ">" if is_default else "-"
        lines.append(f"  {icon} {name}{prefix_str}: {tid}{marker}")
    return "\n".join(lines)


def _team_label(team: dict[str, object]) -> str:
    name = str(team.get("name") or "Unknown")
    prefix = str(team.get("prefix") or "")
    prefix_str = f" [{prefix}]" if prefix else ""
    return f"**{name}**{prefix_str} (`{team.get('id')}`)"


_SWITCH_DEPRECATION = (
    "Deprecated: `team_switch` is an alias of `team_set_default`; use "
    "`team_set_default` instead. Your default team changed for all of your "
    "sessions in this tenant, not just this one.\n\n"
)


class TeamTool(Tool):
    reject_unknown_fields: ClassVar[bool] = True

    def __init__(self, context: AppContext):
        self.name = "team"
        self.description = (
            "Manage team context. Actions: "
            "`team_set_default` (set your default team by exact name/prefix/ID; "
            "it applies to all your sessions in this tenant), "
            "`team_switch` (deprecated alias of team_set_default), "
            "`team_list` (list available teams), "
            "`team_current` (show your default team and how teams are chosen), "
            "`team_members` (list members of a team — ids usable as "
            "assignee_id), "
            "`team_help` (usage info)."
        )
        self.request_model = TeamRequest
        self._context = context

    @staticmethod
    def build_my_teams_resource(context: AppContext) -> dict[str, str]:
        return build_my_teams_resource(context)

    async def run(self, payload: ToolRequest, context: AppContext):
        payload = cast(TeamRequest, payload)

        if payload.action in (
            "team_set_default",
            "team_switch",
            "team_list",
            "team_current",
            "team_members",
        ):
            # Self-heal a cold session (e.g. after token rotation) before
            # any team operation that depends on the loaded team list.
            await ensure_teams_loaded(context)

        if payload.action == "team_set_default":
            return text(await self._set_default(payload, context))

        if payload.action == "team_switch":
            # [BR-05] deprecated alias: same behaviour, note first.
            return text(_SWITCH_DEPRECATION + await self._set_default(payload, context))

        if payload.action == "team_list":
            return await self._handle_list(context)

        if payload.action == "team_current":
            return await self._handle_current(context)

        if payload.action == "team_members":
            return await self._handle_members(payload, context)

        if payload.action == "team_help":
            return text(
                "**Team Management**\n\n"
                "- `team_set_default`: Set your default team by exact name, "
                "prefix, or ID. It changes the default for all your sessions "
                "in this tenant. "
                + 'Example: `{"action": "team_set_default", '
                + '"team_query": "Development"}`\n'
                "- `team_list`: List all available teams.\n"
                "- `team_current`: Show your default team.\n"
                "- `team_members`: List active members of a team (your "
                "default team, or `team_query` if given). Each id is the user "
                "id you pass as `assignee_id` in `task_update`.\n"
                "- `team_help`: Show this help message.\n\n"
                f"{DEFAULT_TEAM_RULE}\n\n"
                "You can also read the `allye://my-teams` resource "
                "for raw team data."
            )

        return text("Unsupported team action.")

    async def _set_default(self, payload: TeamRequest, context: AppContext) -> str:
        """[BR-04]: exact match, then PUT the default team; the report text."""
        if not (payload.team_query or "").strip():
            raise ValueError(
                f"Missing `team_query`: {payload.action} needs the exact team "
                "name, prefix or ID.\n"
                f"Available teams:\n{_format_team_list(context)}\n\n"
                'Next: retry team_set_default with team_query="<exact name, '
                'prefix or ID>".'
            )

        team = match_team_by_name(payload.team_query, context.user_teams)
        team_id = str(team.get("id") or "")
        try:
            saved = await run_in_context(context.api_client.set_default_team, team_id)
        except McpHttpError:
            raise
        except AllyeApiError as exc:
            detail = exc.api_message or str(exc)
            code = exc.code or (f"HTTP {exc.status_code}" if exc.status_code else "")
            code_str = f" ({code})" if code else ""
            raise ValueError(
                f"Could not set the default team{code_str}: {detail}. "
                "Your default team was not changed. "
                "Next: run team_list to refresh your teams and retry, or pass "
                "`team_id` on each call instead."
            ) from None

        shown = saved if isinstance(saved, dict) and saved.get("id") else team
        return (
            f"Default team set to {_team_label(shown)}.\n\n"
            "It is saved for your user in this tenant and applies to all your "
            "sessions. Pass `team_id` on a call to use another team.\n\n"
            f"{DEFAULT_TEAM_RULE}"
        )

    async def _handle_list(self, context: AppContext) -> dict[str, object]:
        if not context.user_teams:
            return text("No teams available. Call `initialize` first.")

        # One read to mark the API default team; a failed read only drops
        # the marker (auth-boundary errors still propagate).
        try:
            default = await run_in_context(context.api_client.get_default_team)
        except McpHttpError:
            raise
        except AllyeApiError as exc:
            context.logger.warning("team_list.default_read_failed: %s", exc.code)
            default = None
        default_id = (
            str(default["id"])
            if isinstance(default, dict) and default.get("id")
            else None
        )

        header = f"**Your teams** ({len(context.user_teams)}):\n\n"
        team_list = _format_team_list(context, default_id)
        tip = (
            "\n\nUse `team_set_default` to set your default team; "
            "`team_current` shows it."
        )
        return text(f"{header}{team_list}{tip}")

    async def _handle_current(self, context: AppContext) -> dict[str, object]:
        try:
            team = await run_in_context(context.api_client.get_default_team)
        except McpHttpError:
            raise
        except AllyeApiError as exc:
            raise ValueError(
                "Could not read your default team "
                f"({exc.code or exc.status_code or 'API error'}): "
                f"{exc.api_message or exc}. Next: retry."
            ) from None

        if isinstance(team, dict) and team.get("id"):
            current = f"Default team: {_team_label(team)}."
        else:
            current = (
                "Default team: none. Set one with team_set_default "
                'team_query="<name|prefix|id>".'
            )
        return text(f"{current}\n\n{DEFAULT_TEAM_RULE}")

    async def _handle_members(
        self, payload: TeamRequest, context: AppContext
    ) -> dict[str, object]:
        # `team_query` selects a team; otherwise the [BR-02] cascade.
        if (payload.team_query or "").strip():
            team = match_team_by_name(payload.team_query, context.user_teams)
            team_id = str(team.get("id") or "")
            team_name: str | None = str(team.get("name") or "")
        else:
            resolved = await resolve_team_id(context, None)
            team_id, team_name = resolved.id, resolved.name

        try:
            members = await run_in_context(
                context.api_client.list_members, team_id=team_id
            )
        except McpHttpError:
            raise
        except Exception as e:  # pragma: no cover - defensive
            return text(f"Failed to list members: {e}")

        members = members or []
        label = team_name or team_id
        if not members:
            return text(f"No active members found in team **{label}**.")

        lines = [f"**Members of {label}** ({len(members)}):", ""]
        for m in members:
            mid = str(m.get("id") or "?")
            name = str(m.get("name") or "?")
            email = str(m.get("email") or "")
            email_str = f" <{email}>" if email else ""
            lines.append(f"  - {name}{email_str}: `{mid}`")
        lines.append("")
        lines.append(
            "Use an id as `assignee_id` in `task_update` to assign that "
            'person (or `assignee_id: "me"` for yourself).'
        )
        return text("\n".join(lines))


__all__ = [
    "DEFAULT_TEAM_RULE",
    "MY_TEAMS_URI",
    "TeamTool",
    "TeamAction",
    "TeamRequest",
    "build_my_teams_resource",
    "ensure_teams_loaded",
]
