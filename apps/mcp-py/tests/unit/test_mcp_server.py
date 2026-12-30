# SPDX-License-Identifier: Elastic-2.0
"""Tests for allye_mcp.interface.mcp_server."""

from __future__ import annotations

from typing import Any, Dict
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from allye_mcp.application.prompt_base import (
    Prompt,
    PromptArgument,
    PromptMessage,
    PromptResult,
)
from allye_mcp.application.prompt_registry import PromptRegistry
from allye_mcp.application.tool_base import Tool, ToolRequest, ToolResponse
from allye_mcp.application.tool_registry import ToolRegistry
from allye_mcp.application.tools.team import DEFAULT_TEAM_RULE
from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.interface.mcp_server import (
    PREFERENCES_LINE,
    McpServerError,
    SimpleMcpServer,
)

# ── Helpers ────────────────────────────────────────────────────────────


class _StubTool(Tool):
    def __init__(self, name: str = "stub_tool"):
        self.name = name
        self.description = f"Stub {name}"

    async def run(self, payload: ToolRequest, context: Any) -> ToolResponse:
        return {"content": [{"type": "text", "text": f"{self.name}-result"}]}


class _FailingTool(Tool):
    name = "fail_tool"
    description = "Always fails"

    async def run(self, payload: ToolRequest, context: Any) -> ToolResponse:
        raise RuntimeError("boom")


class _StubPrompt(Prompt):
    name = "stub_prompt"
    description = "Stub prompt"
    arguments = [PromptArgument(name="q", description="query")]

    def get_messages(self, arguments: Dict[str, Any]) -> PromptResult:
        return PromptResult(
            messages=[PromptMessage(role="user", text=f"q={arguments.get('q', '')}")],
            description="stub",
        )


def _make_server(tools=None, prompts=None):
    ctx = MagicMock()
    ctx.logger = MagicMock()
    ctx.api_client = MagicMock()
    ctx.user_teams = []

    tool_reg = ToolRegistry(tools or [])
    prompt_reg = PromptRegistry(prompts or [])
    return SimpleMcpServer(
        context=ctx,
        registry=tool_reg,
        prompt_registry=prompt_reg,
    )


# ── Initialize ─────────────────────────────────────────────────────────


class TestHandleInitialize:
    """Test initialize method."""

    @patch("allye_mcp.interface.mcp_server.get_session_state", return_value=None)
    async def test_returns_protocol_version(self, _mock_session):
        server = _make_server()
        # Mock _build_auto_init_instructions to avoid real API calls
        server._build_auto_init_instructions = AsyncMock(
            return_value="instructions text"
        )
        resp = await server.handle({"method": "initialize", "id": 1})
        assert resp["result"]["protocolVersion"] == "2025-06-18"

    @patch("allye_mcp.interface.mcp_server.get_session_state", return_value=None)
    async def test_returns_server_info(self, _mock_session):
        server = _make_server()
        server._build_auto_init_instructions = AsyncMock(return_value="instructions")
        resp = await server.handle({"method": "initialize", "id": 1})
        assert resp["result"]["serverInfo"]["name"] == "allye_cloud_mcp_py"

    @patch("allye_mcp.interface.mcp_server.get_session_state", return_value=None)
    async def test_includes_capabilities(self, _mock_session):
        server = _make_server()
        server._build_auto_init_instructions = AsyncMock(return_value="instructions")
        resp = await server.handle({"method": "initialize", "id": 1})
        caps = resp["result"]["capabilities"]
        assert "tools" in caps
        assert "prompts" in caps
        assert "resources" in caps

    @patch("allye_mcp.interface.mcp_server.get_session_state", return_value=None)
    async def test_includes_instructions(self, _mock_session):
        server = _make_server()
        server._build_auto_init_instructions = AsyncMock(return_value="my instructions")
        resp = await server.handle({"method": "initialize", "id": 1})
        assert resp["result"]["instructions"] == "my instructions"

    @patch("allye_mcp.interface.mcp_server.get_session_state", return_value=None)
    async def test_no_instructions_when_auto_init_fails(self, _mock_session):
        server = _make_server()
        server._build_auto_init_instructions = AsyncMock(side_effect=Exception("fail"))
        resp = await server.handle({"method": "initialize", "id": 1})
        assert "instructions" not in resp["result"]

    @patch("allye_mcp.interface.mcp_server.get_session_state", return_value=None)
    async def test_stores_instructions_in_instance_when_no_session(self, _mock_session):
        server = _make_server()
        server._build_auto_init_instructions = AsyncMock(return_value="stored")
        await server.handle({"method": "initialize", "id": 1})
        assert server._init_instructions == "stored"


class TestAutoInitTeamContext:
    """ALY-16.5 [AC-11]: auto-init shows the API default team and the rule."""

    TEAMS = [
        {"id": "team-1", "name": "Development", "prefix": "TEMA"},
        {"id": "team-2", "name": "ShopApp", "prefix": "SHOP"},
    ]

    def _server(self, teams, default):
        server = _make_server()
        api = server.context.api_client
        api.get_profile.return_value = {
            "user": {"id": "user-1", "name": "Bento"},
            "tenant": {"id": "tenant-1", "name": "Fenix"},
            "team": dict(teams[0]),
            "teams": [dict(t) for t in teams],
            "coreDocuments": [{"name": "Core", "content": "core document text"}],
            "userDocuments": [{"name": "My notes", "content": "notes"}],
        }
        api.get_default_team.return_value = dict(default) if default else None
        return server

    async def test_multi_team_with_default(self):
        server = self._server(self.TEAMS, self.TEAMS[1])
        text = await server._build_auto_init_instructions()

        assert "**Default team**: ShopApp [SHOP] (`team-2`)" in text
        assert DEFAULT_TEAM_RULE in text
        assert "`team-1`" in text and "`team-2`" in text
        assert "team_set_default" in text
        assert "pass `team_id` explicitly on memory writes" in text
        for banned in (
            "Active Team",
            "team_switch",
            "Not set (multi-team user)",
            "defaults resolve automatically",
        ):
            assert banned not in text
        server.context.api_client.get_default_team.assert_called_once_with()

    async def test_multi_team_without_default_shows_none(self):
        server = self._server(self.TEAMS, None)
        text = await server._build_auto_init_instructions()

        assert "**Default team**: none" in text
        assert DEFAULT_TEAM_RULE in text
        assert "pass `team_id` explicitly on memory writes" in text
        assert "Active Team" not in text and "team_switch" not in text

    async def test_single_team_has_no_memory_team_id_recommendation(self):
        server = self._server(self.TEAMS[:1], None)
        text = await server._build_auto_init_instructions()

        assert "**Default team**: none" in text
        assert DEFAULT_TEAM_RULE in text
        assert "pass `team_id` explicitly on memory writes" not in text

    async def test_requests_no_document_and_adds_no_document_text(self):
        """[AC-02]: no document request, no document text, no session team."""
        server = self._server(self.TEAMS, None)
        text = await server._build_auto_init_instructions()

        api = server.context.api_client
        api.get_profile.assert_called_once_with()
        assert not any("document" in call[0] for call in api.method_calls)
        api.set_active_team.assert_not_called()
        for document_text in ("core document text", "My notes", "Core Documents"):
            assert document_text not in text
        assert server.context.user_teams == self.TEAMS

    async def test_instructions_are_short_and_end_with_the_preferences_line(self):
        """[AC-01]/[BR-02]/[NFR-01]."""
        server = self._server(
            self.TEAMS + [{"id": "team-3", "name": "Demo", "prefix": "DEMO"}],
            self.TEAMS[0],
        )
        text = await server._build_auto_init_instructions()

        assert len(text) < 1800
        assert text.splitlines()[-1] == PREFERENCES_LINE
        assert PREFERENCES_LINE == "For your preferences call `memory_preferences`."
        assert text.count(PREFERENCES_LINE) == 1
        assert "user_config" not in text

    @pytest.mark.parametrize("count", [1, 8, 12, 14, 15, 20, 60])
    async def test_length_stays_under_the_limit_for_any_number_of_teams(self, count):
        """[NFR-01]: guide trimmed first, then the compact team block."""
        teams = [
            {
                "id": f"{n:08d}-0000-0000-0000-000000000000",
                "name": f"Team number {n}",
                "prefix": f"T{n:02}",
            }
            for n in range(count)
        ]
        server = self._server(teams, teams[0])
        text = await server._build_auto_init_instructions()

        assert len(text) < 1800
        assert text.splitlines()[-1] == PREFERENCES_LINE
        assert text.count(PREFERENCES_LINE) == 1
        assert "**Default team**: Team number 0" in text
        assert server.context.user_teams == teams

    async def test_many_teams_use_the_compact_block(self):
        teams = [
            {"id": f"{n:08d}-0000-0000-0000-000000000000", "name": f"T{n}"}
            for n in range(40)
        ]
        server = self._server(teams, teams[0])
        text = await server._build_auto_init_instructions()

        assert "**Teams**: 40; list them with `team.team_list`." in text
        assert "00000039-0000" not in text

    async def test_default_team_auth_error_propagates(self):
        """A grant/auth boundary error on the default-team read is not swallowed."""
        server = self._server(self.TEAMS, None)
        server.context.api_client.get_default_team.side_effect = McpHttpError(
            401, "MCP_UNAUTHORIZED", "The grant is no longer valid."
        )

        with pytest.raises(McpHttpError) as caught:
            await server._build_auto_init_instructions()

        assert caught.value.status_code == 401

    async def test_default_team_read_failure_shows_none(self):
        server = self._server(self.TEAMS, None)
        server.context.api_client.get_default_team.side_effect = AllyeApiError(
            "boom", status_code=500
        )
        text = await server._build_auto_init_instructions()

        assert "**Default team**: none" in text


# ── tools/list ─────────────────────────────────────────────────────────


class TestHandleToolsList:
    """Test tools/list method."""

    async def test_returns_tool_definitions(self):
        server = _make_server(tools=[_StubTool("t1"), _StubTool("t2")])
        resp = await server.handle({"method": "tools/list", "id": 2})
        assert resp["jsonrpc"] == "2.0"
        assert resp["id"] == 2
        assert len(resp["result"]["tools"]) == 2

    async def test_empty_tools(self):
        server = _make_server()
        resp = await server.handle({"method": "tools/list", "id": 1})
        assert resp["result"]["tools"] == []


# ── tools/call ─────────────────────────────────────────────────────────


class TestHandleToolsCall:
    """Test tools/call method."""

    async def test_executes_tool(self):
        server = _make_server(tools=[_StubTool("my_tool")])
        resp = await server.handle(
            {
                "method": "tools/call",
                "id": 3,
                "params": {"name": "my_tool", "arguments": {}},
            }
        )
        assert resp["result"]["content"][0]["text"] == "my_tool-result"

    async def test_returns_error_on_tool_failure(self):
        server = _make_server(tools=[_FailingTool()])
        resp = await server.handle(
            {
                "method": "tools/call",
                "id": 4,
                "params": {"name": "fail_tool", "arguments": {}},
            }
        )
        assert resp["result"]["isError"] is True
        assert "boom" in resp["result"]["content"][0]["text"]

    async def test_boundary_error_escapes_tool_result(self):
        server = _make_server(tools=[_FailingTool()])
        server.registry.execute = AsyncMock(
            side_effect=McpHttpError(
                503,
                "MCP_AUTH_UNAVAILABLE",
                "The authorization service is unavailable.",
            )
        )
        with pytest.raises(McpHttpError) as caught:
            await server.handle(
                {
                    "method": "tools/call",
                    "id": 5,
                    "params": {"name": "fail_tool", "arguments": {}},
                }
            )
        assert caught.value.status_code == 503

    async def test_no_team_preflight_before_a_tool_call(self):
        """ALY-16 NFR-01: tools/call makes no team/profile/core-doc read."""
        import logging

        from allye_mcp.infrastructure.config import Settings
        from allye_mcp.infrastructure.context import AppContext

        api = MagicMock()
        context = AppContext(
            settings=Settings(), logger=logging.getLogger("test"), api_client=api
        )
        server = SimpleMcpServer(
            context=context,
            registry=ToolRegistry([_StubTool("my_tool")]),
            prompt_registry=PromptRegistry([]),
        )
        resp = await server.handle(
            {
                "method": "tools/call",
                "id": 7,
                "params": {"name": "my_tool", "arguments": {}},
            }
        )
        assert resp["result"]["content"][0]["text"] == "my_tool-result"
        assert api.method_calls == []

    async def test_raises_on_missing_tool_name(self):
        server = _make_server()
        with pytest.raises(McpServerError, match="Missing tool name"):
            await server.handle(
                {
                    "method": "tools/call",
                    "id": 5,
                    "params": {},
                }
            )

    async def test_handles_none_params(self):
        server = _make_server()
        with pytest.raises(McpServerError, match="Missing tool name"):
            await server.handle({"method": "tools/call", "id": 6})


# ── prompts/list ──────────────────────────────────────────────────────


class TestHandlePromptsList:
    """Test prompts/list method."""

    async def test_returns_prompt_definitions(self):
        server = _make_server(prompts=[_StubPrompt()])
        resp = await server.handle({"method": "prompts/list", "id": 7})
        assert len(resp["result"]["prompts"]) == 1
        assert resp["result"]["prompts"][0]["name"] == "stub_prompt"


# ── prompts/get ───────────────────────────────────────────────────────


class TestHandlePromptsGet:
    """Test prompts/get method."""

    async def test_returns_prompt_messages(self):
        server = _make_server(prompts=[_StubPrompt()])
        resp = await server.handle(
            {
                "method": "prompts/get",
                "id": 8,
                "params": {"name": "stub_prompt", "arguments": {"q": "hello"}},
            }
        )
        assert len(resp["result"]["messages"]) == 1
        assert "q=hello" in resp["result"]["messages"][0]["content"]["text"]

    async def test_raises_on_missing_prompt_name(self):
        server = _make_server()
        with pytest.raises(McpServerError, match="Missing prompt name"):
            await server.handle(
                {
                    "method": "prompts/get",
                    "id": 9,
                    "params": {},
                }
            )


# ── resources/list ────────────────────────────────────────────────────


class TestHandleResourcesList:
    """Test resources/list method."""

    async def test_returns_my_teams_resource(self):
        server = _make_server()
        resp = await server.handle({"method": "resources/list", "id": 10})
        resources = resp["result"]["resources"]
        assert len(resources) == 1
        assert resources[0]["name"] == "My Teams"
        assert resources[0]["uri"] == "allye://my-teams"


# ── resources/read ────────────────────────────────────────────────────


class TestHandleResourcesRead:
    """Test resources/read method."""

    async def test_raises_on_unknown_uri(self):
        server = _make_server()
        with pytest.raises(McpServerError, match="Unsupported resource URI"):
            await server.handle(
                {
                    "method": "resources/read",
                    "id": 11,
                    "params": {"uri": "unknown://resource"},
                }
            )


# ── notifications ─────────────────────────────────────────────────────


class TestHandleNotifications:
    """Test notification methods (no response expected)."""

    async def test_initialized_returns_none(self):
        server = _make_server()
        resp = await server.handle({"method": "notifications/initialized", "id": 12})
        assert resp is None

    async def test_cancelled_returns_none(self):
        server = _make_server()
        resp = await server.handle({"method": "notifications/cancelled", "id": 13})
        assert resp is None


# ── Other methods ─────────────────────────────────────────────────────


class TestHandleOtherMethods:
    """Test logging/setLevel, resources/templates/list, unknown methods."""

    async def test_logging_set_level(self):
        server = _make_server()
        resp = await server.handle({"method": "logging/setLevel", "id": 14})
        assert resp["result"] == {}

    async def test_ping(self):
        server = _make_server()
        resp = await server.handle({"method": "ping", "id": 15})
        assert resp["result"] == {}

    async def test_resources_templates_list(self):
        server = _make_server()
        resp = await server.handle({"method": "resources/templates/list", "id": 15})
        assert resp["result"]["resourceTemplates"] == []

    async def test_resources_subscribe_returns_error(self):
        server = _make_server()
        resp = await server.handle({"method": "resources/subscribe", "id": 16})
        assert resp["error"]["code"] == -32601

    async def test_unknown_method_returns_error(self):
        server = _make_server()
        resp = await server.handle({"method": "some/unknown", "id": 17})
        assert resp["error"]["code"] == -32601
        assert "some/unknown" in resp["error"]["message"]

    async def test_preserves_request_id(self):
        server = _make_server()
        resp = await server.handle({"method": "tools/list", "id": "custom-id"})
        assert resp["id"] == "custom-id"
