# SPDX-License-Identifier: Elastic-2.0
"""Initialization tool implementation."""

from __future__ import annotations

import json
from typing import Any, Dict, List, Literal, Optional, cast

from pydantic import Field

from allye_mcp.application.presenters import text
from allye_mcp.application.tool_base import Tool, ToolRequest
from allye_mcp.application.tools.team import DEFAULT_TEAM_RULE
from allye_mcp.domain.initialization import InitializationService
from allye_mcp.domain.user_config import DEPRECATION_WARNING
from allye_mcp.infrastructure.context import AppContext
from allye_mcp.infrastructure.auth.errors import McpHttpError

InitializeAction = Literal["init"]

# [BR-02]: closes the session instructions of initialize and of auto-init.
PREFERENCES_LINE = "For your preferences call `memory_preferences`."


def _name_of(value: Any) -> Any:
    return value.get("name") if isinstance(value, dict) else value


def _key_of(value: Any) -> Any:
    return value.get("key") if isinstance(value, dict) else value


def compact_team(team: Any) -> Optional[Dict[str, Any]]:
    """``{id, name, prefix}`` of a team, or None without an id ([BR-12])."""
    if not isinstance(team, dict) or not team.get("id"):
        return None
    return {"id": team["id"], "name": team.get("name"), "prefix": team.get("prefix")}


def profile_teams(profile: Any) -> List[Dict[str, Any]]:
    """The caller's memberships from an API profile (legacy: its ``team``)."""
    if not isinstance(profile, dict):
        return []
    teams = profile.get("teams")
    if isinstance(teams, list) and teams:
        return [t for t in teams if isinstance(t, dict) and t.get("id")]
    legacy = profile.get("team")
    return [legacy] if isinstance(legacy, dict) and legacy.get("id") else []


def team_text(team: Dict[str, Any]) -> str:
    prefix = team.get("prefix")
    prefix_str = f" [{prefix}]" if prefix else ""
    return f"{team.get('name') or '?'}{prefix_str} (`{team['id']}`)"


def team_context_lines(
    default_team: Optional[Dict[str, Any]], teams: List[Dict[str, Any]]
) -> List[str]:
    """The [BR-09] team block shared by the initialize tool and auto-init."""
    default = compact_team(default_team)
    lines = [
        f"- **Default team**: {team_text(default) if default else 'none'}",
        f"- **Teams** ({len(teams)}):",
    ]
    for team in teams:
        lines.append(f"  - {team_text(team)}")
    lines.extend(
        [
            f"- {DEFAULT_TEAM_RULE}",
            "- Set or change the default team with "
            '`team.team_set_default team_query="<name|prefix|id>"`; it applies '
            "to all your sessions in this tenant. `team.team_current` shows it.",
        ]
    )
    if len(teams) > 1:
        lines.append(
            "- You belong to several teams and the default team is shared by "
            "all your sessions: pass `team_id` explicitly on memory writes "
            "(`intelligence` `memory_save`) so each memory lands in the "
            "intended team."
        )
    return lines


class InitializeRequest(ToolRequest):
    action: InitializeAction = Field(description="Initialization operation to execute.")
    include_user_docs: Optional[bool] = Field(
        default=None,
        description=(
            "Deprecated and ignored: no documents are returned. "
            "Use `memory_preferences` for preferences."
        ),
    )


class InitializeTool(Tool):
    name = "initialize"
    description = (
        "Initializes the Allye Cloud environment or processes the personalized setup."
    )
    request_model = InitializeRequest

    def __init__(self, context: AppContext):
        self._context = context
        self._service = InitializationService(context.api_client, context.logger)

    async def run(self, payload: ToolRequest, context: AppContext):
        payload = cast(InitializeRequest, payload)
        if payload.action == "init":
            return await self._handle_init(payload)
        return text("❌ Unknown initialization action.")

    async def _handle_init(self, payload: InitializeRequest):
        try:
            data = await self._service.gather_data()
        except McpHttpError:
            raise
        except Exception as exc:  # pragma: no cover - defensive
            self._context.logger.error("Initialize failed: %s", exc)
            return text(
                "❌ Failed to load initialization data. "
                "Verify that the token has API access."
            )

        if not data.profile:
            return text(
                "⚠️ Could not load the profile. Confirm the token has API access."
            )

        profile = data.profile or {}
        teams = profile_teams(profile)
        # Compatibility fields for the pre-spec-4 Pi extension ([BR-12]):
        # the raw API ``team`` is the first membership, never the default.
        compat_profile = {
            **profile,
            "team": compact_team(data.default_team),
            "teams": [compact_team(team) for team in teams],
        }
        payload_dict = {
            "profile": compat_profile,
            "my_open_tasks": [
                {
                    "key": item.get("key"),
                    "title": item.get("title"),
                    "status": _name_of(item.get("status")),
                    "spec": _key_of(item.get("spec")),
                }
                for item in data.my_open_tasks
            ],
            "my_specs_in_review": [
                {
                    "key": item.get("key"),
                    "title": item.get("title"),
                    "status": _name_of(item.get("status")),
                }
                for item in data.my_specs_in_review
            ],
        }

        user_info = profile.get("user") or {}
        tenant_info = profile.get("tenant") or {}
        # Membership cache only; no team is selected or restored ([D-11]).
        self._context.user_teams = teams

        context_lines = ["📋 **User Context**"]
        if user_info.get("id"):
            context_lines.append(f"- **user_id**: `{user_info['id']}`")
        if user_info.get("name"):
            context_lines.append(f"- **user_name**: {user_info['name']}")
        if tenant_info.get("id"):
            context_lines.append(f"- **tenant_id**: `{tenant_info['id']}`")
        if tenant_info.get("name"):
            context_lines.append(f"- **tenant_name**: {tenant_info['name']}")
        context_lines.extend(team_context_lines(data.default_team, teams))

        message_lines = context_lines + [
            "",
            "📦 **Complete initialization data**",
            "```json",
            json.dumps(payload_dict, ensure_ascii=False, indent=2),
            "```",
        ]

        if payload.include_user_docs:
            self._context.logger.info("initialize include_user_docs is deprecated")
            message_lines.extend(["", f"⚠️ {DEPRECATION_WARNING}"])

        message_lines.extend(
            [
                "",
                "🧠 Start with `intelligence` (`memory_search`) for past context "
                "and save decisions with `memory_save`.",
                "",
                PREFERENCES_LINE,
            ]
        )

        return text("\n".join(message_lines))
