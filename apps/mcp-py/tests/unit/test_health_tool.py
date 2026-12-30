"""Unit tests for HealthTool."""

from __future__ import annotations

import pytest

from allye_mcp.application.tools.health import HealthTool
from tests.conftest import DEFAULT_TEAM_ID


@pytest.fixture()
def context(make_context, mock_api_client):
    return make_context(mock_api_client, default_team=DEFAULT_TEAM_ID)


@pytest.fixture()
def tool(context):
    return HealthTool(context)


class TestHealthCheck:
    async def test_returns_healthy_status(self, tool, context, mock_api_client):
        mock_api_client.get_health.return_value = {"status": "ok"}
        result = await tool.execute({}, context)
        content = result["content"][0]["text"]
        assert "ok" in content
        mock_api_client.get_health.assert_called_once()

    async def test_returns_unknown_when_empty_response(
        self, tool, context, mock_api_client
    ):
        mock_api_client.get_health.return_value = {}
        result = await tool.execute({}, context)
        content = result["content"][0]["text"]
        assert "unknown" in content

    async def test_returns_unknown_when_none_response(
        self, tool, context, mock_api_client
    ):
        mock_api_client.get_health.return_value = None
        result = await tool.execute({}, context)
        content = result["content"][0]["text"]
        assert "unknown" in content

    async def test_response_contains_title(self, tool, context, mock_api_client):
        mock_api_client.get_health.return_value = {"status": "ok"}
        result = await tool.execute({}, context)
        content = result["content"][0]["text"]
        assert "Health" in content
