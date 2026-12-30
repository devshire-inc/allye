"""Unit tests for ApiCatalogTool."""

from __future__ import annotations

import pytest

from allye_mcp.application.tools.api_catalog import ApiCatalogTool
from tests.conftest import DEFAULT_TEAM_ID

# Valid UUIDs for test data
API_UUID = "11111111-1111-1111-1111-111111111111"
EXPLICIT_TEAM_UUID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"

SAMPLE_API_SPEC = {
    "id": API_UUID,
    "title": "Users API",
    "description": "User management endpoints",
    "slug": "users-api",
    "lifecycle_status": "published",
}

SAMPLE_SEARCH_RESULT = {
    "data": [
        {
            "id": API_UUID,
            "title": "Users API",
            "description": "User management",
            "similarity": 0.92,
        }
    ]
}


@pytest.fixture()
def context(make_context, mock_api_client):
    return make_context(mock_api_client, default_team=DEFAULT_TEAM_ID)


@pytest.fixture()
def tool(context):
    return ApiCatalogTool(context)


class TestApiCatalogSearch:
    async def test_returns_search_results(self, tool, context, mock_api_client):
        # search uses api.search_api_catalog_semantic via _call (not _call_list)
        # service returns _ensure_dict(result) which keeps {"data": [...]} as-is
        # tool then accesses result.get("data", [])
        mock_api_client.search_api_catalog_semantic.return_value = SAMPLE_SEARCH_RESULT
        result = await tool.execute(
            {"action": "api_catalog_search", "query": "users"}, context
        )
        content = result["content"][0]["text"]
        assert "Users API" in content
        assert "users" in content

    async def test_empty_search_results(self, tool, context, mock_api_client):
        mock_api_client.search_api_catalog_semantic.return_value = {"data": []}
        result = await tool.execute(
            {"action": "api_catalog_search", "query": "nonexistent"}, context
        )
        content = result["content"][0]["text"]
        assert "No APIs found" in content

    async def test_missing_query(self, tool, context):
        result = await tool.execute({"action": "api_catalog_search"}, context)
        content = result["content"][0]["text"]
        assert "query" in content.lower() or "❌" in content

    async def test_null_string_query_treated_as_missing(self, tool, context):
        result = await tool.execute(
            {"action": "api_catalog_search", "query": "null"}, context
        )
        content = result["content"][0]["text"]
        assert "query" in content.lower() or "❌" in content


class TestApiCatalogList:
    async def test_returns_api_list(self, tool, context, mock_api_client):
        # list uses api.list_api_catalog via _call_list which calls _ensure_list
        # _ensure_list handles both list and {"data": [...]} formats
        mock_api_client.list_api_catalog.return_value = [SAMPLE_API_SPEC]
        result = await tool.execute({"action": "api_catalog_list"}, context)
        content = result["content"][0]["text"]
        assert "Users API" in content

    async def test_empty_list(self, tool, context, mock_api_client):
        mock_api_client.list_api_catalog.return_value = []
        result = await tool.execute({"action": "api_catalog_list"}, context)
        content = result["content"][0]["text"]
        assert "No APIs found" in content

    async def test_passes_pagination(self, tool, context, mock_api_client):
        mock_api_client.list_api_catalog.return_value = []
        await tool.execute(
            {"action": "api_catalog_list", "limit": 5, "offset": 10}, context
        )
        call_kwargs = mock_api_client.list_api_catalog.call_args
        assert call_kwargs.kwargs.get("limit") == 5
        assert call_kwargs.kwargs.get("offset") == 10


class TestApiCatalogGet:
    async def test_returns_api_details(self, tool, context, mock_api_client):
        # get uses api.get_api_catalog via _call_dict which calls _ensure_dict
        mock_api_client.get_api_catalog.return_value = SAMPLE_API_SPEC
        result = await tool.execute(
            {"action": "api_catalog_get", "id": API_UUID}, context
        )
        content = result["content"][0]["text"]
        assert "Users API" in content

    async def test_uses_api_spec_id_field(self, tool, context, mock_api_client):
        mock_api_client.get_api_catalog.return_value = SAMPLE_API_SPEC
        result = await tool.execute(
            {"action": "api_catalog_get", "api_spec_id": API_UUID}, context
        )
        content = result["content"][0]["text"]
        assert "Users API" in content

    async def test_missing_id(self, tool, context):
        result = await tool.execute({"action": "api_catalog_get"}, context)
        content = result["content"][0]["text"]
        assert "api_spec_id" in content or "id" in content.lower() or "❌" in content


class TestApiCatalogValidation:
    async def test_invalid_action_rejected(self, tool, context):
        with pytest.raises(Exception):
            await tool.execute({"action": "api_catalog_invalid"}, context)

    async def test_explicit_team_id_used(self, tool, context, mock_api_client):
        mock_api_client.list_api_catalog.return_value = []
        await tool.execute(
            {"action": "api_catalog_list", "team_id": EXPLICIT_TEAM_UUID}, context
        )
        call_kwargs = mock_api_client.list_api_catalog.call_args
        assert call_kwargs.kwargs.get("team_id") == EXPLICIT_TEAM_UUID


class TestApiCatalogTeamResolution:
    """ALY-16 BR-11: catalog reads send only an explicit team."""

    async def test_reads_send_no_team_and_read_no_default(
        self, make_context, mock_api_client
    ):
        mock_api_client.get_default_team.return_value = {"id": "t-b", "name": "B"}
        mock_api_client.list_api_catalog.return_value = []
        ctx = make_context(mock_api_client)
        await ApiCatalogTool(ctx).execute({"action": "api_catalog_list"}, ctx)
        call_kwargs = mock_api_client.list_api_catalog.call_args
        assert call_kwargs.kwargs.get("team_id") is None
        mock_api_client.get_default_team.assert_not_called()
