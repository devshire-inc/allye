"""ActionTool: oneOf schema per action and dispatch by action."""

from __future__ import annotations

from typing import Literal, Optional

import pytest
from pydantic import ConfigDict

from allye_mcp.application.action_tool import ActionTool, compact_schema
from allye_mcp.application.presenters import text
from allye_mcp.application.tool_base import ToolRequest


class _Base(ToolRequest):
    model_config = ConfigDict(extra="forbid")


class PingRequest(_Base):
    action: Literal["ping"]
    title: str


class EchoRequest(_Base):
    action: Literal["echo"]
    message: str
    loud: Optional[bool] = None


class DemoTool(ActionTool):
    name = "demo"
    description = "Demo"
    request_models = {"ping": PingRequest, "echo": EchoRequest}

    async def _handle_ping(self, payload, context):
        return text(f"pong {payload.title}")

    async def _handle_echo(self, payload, context):
        return text(payload.message.upper() if payload.loud else payload.message)


@pytest.fixture()
def tool():
    return DemoTool()


def test_schema_is_one_of_with_only_each_action_fields(tool):
    schema = tool.schema()["inputSchema"]
    branches = {
        branch["properties"]["action"]["const"]: set(branch["properties"])
        for branch in schema["oneOf"]
    }
    assert branches == {
        "ping": {"action", "title"},
        "echo": {"action", "message", "loud"},
    }
    assert schema["type"] == "object"


def test_compact_schema_keeps_a_field_named_title(tool):
    branch = tool.schema()["inputSchema"]["oneOf"][0]
    assert "title" in branch["properties"]
    assert "title" not in branch
    assert "title" not in branch["properties"]["title"]


def test_compact_schema_handles_nested_lists():
    assert compact_schema({"anyOf": [{"title": "X", "type": "string"}]}) == {
        "anyOf": [{"type": "string"}]
    }


async def test_dispatches_to_handler(tool):
    result = await tool.execute({"action": "echo", "message": "hi", "loud": True}, None)
    assert result["content"][0]["text"] == "HI"


async def test_unknown_action_lists_valid_ones(tool):
    with pytest.raises(
        ValueError, match="Unsupported demo action 'nope'. Use one of: ping, echo"
    ):
        await tool.execute({"action": "nope"}, None)


async def test_missing_action_lists_valid_ones(tool):
    with pytest.raises(ValueError, match="Use one of: ping, echo"):
        await tool.execute({}, None)


async def test_validation_error_is_compact_and_names_the_field(tool):
    with pytest.raises(ValueError) as caught:
        await tool.execute({"action": "ping", "title": "x", "extra": 1}, None)
    assert str(caught.value).startswith("Invalid arguments for ping: extra:")
    assert "pydantic" not in str(caught.value)
