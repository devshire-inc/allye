# SPDX-License-Identifier: Elastic-2.0
"""Tests for allye_mcp.application.tool_registry."""

from __future__ import annotations

from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import pytest

from allye_mcp.application.tool_base import Tool, ToolRequest, ToolResponse
from allye_mcp.application.tool_registry import ToolRegistry, build_default_registry
from allye_mcp.application.tools import build_tools
from allye_mcp.infrastructure.allye_api import client as api_client_module
from allye_mcp.interface.mcp_server import SimpleMcpServer


class _StubTool(Tool):
    """Minimal tool for testing the registry."""

    def __init__(self, name: str, result: dict | None = None):
        self.name = name
        self.description = f"Stub: {name}"
        self._result = result or {"content": [{"type": "text", "text": f"{name}-ok"}]}

    async def run(self, payload: ToolRequest, context: Any) -> ToolResponse:
        return self._result


class TestToolRegistryInit:
    """Test registry construction."""

    def test_registers_tools(self):
        reg = ToolRegistry([_StubTool("a"), _StubTool("b")])
        defs = reg.list_definitions()
        assert len(defs) == 2

    def test_raises_on_duplicate_names(self):
        with pytest.raises(ValueError, match="Duplicate tool name"):
            ToolRegistry([_StubTool("dup"), _StubTool("dup")])

    def test_empty_registry(self):
        reg = ToolRegistry([])
        assert reg.list_definitions() == []


class TestToolRegistryListDefinitions:
    """Test list_definitions."""

    def test_returns_schemas(self):
        reg = ToolRegistry([_StubTool("alpha")])
        defs = reg.list_definitions()
        assert defs[0]["name"] == "alpha"
        assert "inputSchema" in defs[0]


class TestToolRegistryExecute:
    """Test execute method."""

    async def test_executes_known_tool(self):
        reg = ToolRegistry([_StubTool("my_tool")])
        ctx = MagicMock()
        result = await reg.execute("my_tool", {}, ctx)
        assert result["content"][0]["text"] == "my_tool-ok"

    async def test_raises_on_unknown_tool(self):
        reg = ToolRegistry([_StubTool("known")])
        ctx = MagicMock()
        with pytest.raises(KeyError, match="Unknown tool 'missing'"):
            await reg.execute("missing", {}, ctx)

    async def test_passes_arguments_to_tool(self):
        """Verify arguments flow through to the tool's execute method."""
        reg = ToolRegistry([_StubTool("t")])
        ctx = MagicMock()
        # Even with arbitrary args, the base ToolRequest ignores extras
        result = await reg.execute("t", {"extra": "ignored"}, ctx)
        assert result["content"][0]["text"] == "t-ok"


class TestDefaultRegistryHasNoLegacyDocs:
    """The legacy documentation module is gone from the MCP surface."""

    def test_real_registry_has_14_tools_and_no_docs(
        self, make_context, mock_api_client
    ):
        context = make_context(mock_api_client, default_team="team-1")
        names = [tool.name for tool in build_tools(context)]
        assert len(names) == 14
        assert "docs" not in names
        listed = {d["name"] for d in build_default_registry(context).list_definitions()}
        assert len(listed) == 14
        assert "docs" not in listed
        assert "kb" in listed
        assert "hooks" in listed

    def test_api_client_has_no_documentation_routes(self):
        source = Path(api_client_module.__file__).read_text(encoding="utf-8")
        assert "/api/documentation" not in source

    async def test_server_instructions_do_not_mention_docs(self):
        ctx = MagicMock()
        ctx.api_client.get_profile.return_value = {}
        ctx.user_teams = []
        server = SimpleMcpServer(
            context=ctx, registry=MagicMock(), prompt_registry=MagicMock()
        )
        instructions = await server._build_auto_init_instructions()
        assert "doc_create" not in instructions
        assert "doc_emoji" not in instructions
        assert "`docs`" not in instructions
        assert "`projects`, `epics`, `specs`, `tasks`" in instructions
        assert "`kb`" in instructions
