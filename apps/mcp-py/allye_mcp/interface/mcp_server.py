# SPDX-License-Identifier: Elastic-2.0
"""Lightweight MCP server implementation backed by the tool registry."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from allye_mcp.application.prompt_registry import (
    PromptRegistry,
    build_default_prompt_registry,
)
from allye_mcp.application.tool_registry import ToolRegistry, build_default_registry
from allye_mcp.application.tools.initialize import (
    PREFERENCES_LINE,
    team_text,
    compact_team,
    profile_teams,
    team_context_lines,
)
from allye_mcp.application.tools.team import (
    MY_TEAMS_URI,
    TeamTool,
    ensure_teams_loaded,
)
from allye_mcp.domain.plan_limits import PLAN_LIMIT_CODE, explain_plan_limit
from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.infrastructure.context import AppContext
from allye_mcp.infrastructure.request_context import get_session_state


class McpServerError(RuntimeError):
    pass


# [NFR-01]: the session instructions stay shorter than this many characters.
MAX_INSTRUCTIONS_LENGTH = 1800

# Optional guide bullets, dropped from the end when the context is long.
_USAGE_GUIDE = [
    "- Start with `intelligence` (`memory_search`): past decisions live there.",
    "- Plan work in `projects`, `epics`, `specs`, `tasks`: `spec_context`, then `task_next`; no free status changes and no deletes.",
    "- Never call `spec_approve` unless the user explicitly asked.",
    "- Docs live in `kb`; load skill `tools-quickref` for the action reference.",
]


def _compact_team_lines(
    default_team: Optional[Dict[str, Any]], teams: List[Dict[str, Any]]
) -> List[str]:
    """Team block for tenants with so many teams that the full one would break
    [NFR-01]: the default team and a pointer to ``team_list``."""
    default = compact_team(default_team)
    return [
        f"- **Default team**: {team_text(default) if default else 'none'}",
        f"- **Teams**: {len(teams)}; list them with `team.team_list`.",
        "- Set the default team with `team.team_set_default`; pass `team_id` "
        "explicitly on memory writes.",
    ]


def _with_usage_guide(head: List[str], team_blocks: List[List[str]]) -> str:
    """The context with as much as fits [NFR-01]: the full team block, then the
    compact one; the usage guide is trimmed first. The preferences line always
    closes the text ([BR-02])."""
    for team_lines in team_blocks:
        guide = list(_USAGE_GUIDE)
        while True:
            lines = [*head, *team_lines]
            if guide:
                lines.extend(["", "## Using Allye", *guide])
            lines.extend(["", PREFERENCES_LINE])
            instructions = "\n".join(lines)
            if len(instructions) < MAX_INSTRUCTIONS_LENGTH:
                return instructions
            if not guide:
                break
            guide.pop()
    return instructions


@dataclass
class SimpleMcpServer:
    context: AppContext
    registry: ToolRegistry
    prompt_registry: PromptRegistry
    _init_instructions: Optional[str] = field(default=None, repr=False)

    async def _build_auto_init_instructions(self) -> str:
        """Load Allye context automatically on MCP protocol initialize."""
        api = self.context.api_client
        logger = self.context.logger

        from allye_mcp.domain._service_base import run_in_context

        try:
            profile = await run_in_context(api.get_profile)
        except McpHttpError:
            raise
        except Exception as exc:
            logger.warning("Auto-init API call failed: %s", exc)
            profile = None

        if not isinstance(profile, dict):
            profile = {}

        user_info = profile.get("user") or {}
        tenant_info = profile.get("tenant") or {}
        teams_list = profile_teams(profile)

        # Membership cache only; no team is selected or restored ([D-11]).
        self.context.user_teams = teams_list

        # One default-team read ([BR-09], [NFR-01]); a failed read shows none.
        default_team: Optional[Dict[str, Any]] = None
        try:
            found = await run_in_context(api.get_default_team)
        except McpHttpError:
            raise
        except AllyeApiError as exc:
            logger.warning("Auto-init default team read failed: %s", exc.code)
            found = None
        if isinstance(found, dict) and found.get("id"):
            default_team = found

        lines = [
            "# Allye Cloud Context (Auto-initialized)",
            "",
            "## User Context",
            f"- **User**: {user_info.get('name', 'Unknown')} (`{user_info.get('id', 'N/A')}`)",
            f"- **Tenant**: {tenant_info.get('name', 'Unknown')} (`{tenant_info.get('id', 'N/A')}`)",
        ]
        return _with_usage_guide(
            lines,
            [
                team_context_lines(default_team, teams_list),
                _compact_team_lines(default_team, teams_list),
            ],
        )

    async def handle(self, request: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        method = request.get("method")
        request_id = request.get("id")

        if method == "initialize":
            # Auto-load Allye context
            try:
                instructions = await self._build_auto_init_instructions()
            except McpHttpError:
                raise
            except Exception as exc:
                self.context.logger.warning("Auto-init failed: %s", exc)
                instructions = None

            session = get_session_state()

            # Store instructions in session state (HTTP) or instance (STDIO)
            if session is not None:
                session.init_instructions = instructions
            else:
                self._init_instructions = instructions

            result: Dict[str, Any] = {
                "protocolVersion": "2025-06-18",
                "capabilities": {
                    "tools": {},
                    "prompts": {},
                    "resources": {},
                    "logging": {},
                },
                "serverInfo": {"name": "allye_cloud_mcp_py", "version": "0.1.0"},
            }

            if instructions:
                result["instructions"] = instructions

            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": result,
            }

        if method == "tools/list":
            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {"tools": self.registry.list_definitions()},
            }

        if method == "tools/call":
            params = request.get("params") or {}
            name = params.get("name")
            arguments = params.get("arguments") or {}

            if not name:
                raise McpServerError("Missing tool name in tools/call payload")

            try:
                # No per-call team preflight: the team is resolved per call
                # by the tools that need one ([BR-02], [NFR-01]).
                result = await self.registry.execute(name, arguments, self.context)
            except McpHttpError:
                raise
            except Exception as exc:
                self.context.logger.warning(
                    "Tool '%s' raised %s: %s",
                    name,
                    type(exc).__name__,
                    exc,
                )
                message = f"Error: {exc}"
                if isinstance(exc, AllyeApiError) and exc.code == PLAN_LIMIT_CODE:
                    message = explain_plan_limit(exc.api_message)
                result = {
                    "content": [{"type": "text", "text": message}],
                    "isError": True,
                }

            return {"jsonrpc": "2.0", "id": request_id, "result": result}

        if method == "resources/list":
            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {
                    "resources": [
                        {
                            "uri": MY_TEAMS_URI,
                            "name": "My Teams",
                            "mimeType": "application/json",
                        }
                    ]
                },
            }

        if method == "resources/read":
            params = request.get("params") or {}
            uri = params.get("uri")
            if uri != MY_TEAMS_URI:
                raise McpServerError(f"Unsupported resource URI: {uri}")

            await ensure_teams_loaded(self.context)

            resource = TeamTool.build_my_teams_resource(self.context)
            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {
                    "contents": [
                        {
                            "uri": resource["uri"],
                            "mimeType": resource["mimeType"],
                            "text": resource["text"],
                        }
                    ]
                },
            }

        if method == "prompts/list":
            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {"prompts": self.prompt_registry.list_definitions()},
            }

        if method == "prompts/get":
            params = request.get("params") or {}
            name = params.get("name")
            arguments = params.get("arguments") or {}

            if not name:
                raise McpServerError("Missing prompt name in prompts/get payload")

            prompt_result = self.prompt_registry.get(name, arguments)

            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": prompt_result.to_dict(),
            }

        if method == "ping":
            return {"jsonrpc": "2.0", "id": request_id, "result": {}}
        if method == "notifications/initialized":
            # Notifications do not require a response
            return None

        if method == "notifications/cancelled":
            # Client cancelled a request - no response needed
            return None

        if method == "logging/setLevel":
            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {},
            }

        if method == "resources/templates/list":
            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {"resourceTemplates": []},
            }

        if method == "resources/subscribe":
            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "error": {
                    "code": -32601,
                    "message": "Method not found: resources/subscribe",
                },
            }

        return {
            "jsonrpc": "2.0",
            "id": request_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        }


def build_server(context: AppContext) -> SimpleMcpServer:
    registry = build_default_registry(context)
    prompt_registry = build_default_prompt_registry()
    return SimpleMcpServer(
        context=context,
        registry=registry,
        prompt_registry=prompt_registry,
    )
