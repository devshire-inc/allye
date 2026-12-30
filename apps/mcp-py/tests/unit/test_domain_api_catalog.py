"""Unit tests for allye_mcp.domain.api_catalog.ApiCatalogService."""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest

from allye_mcp.domain.api_catalog import ApiCatalogService

UUID1 = "11111111-1111-1111-1111-111111111111"
TEAM_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"


@pytest.fixture()
def catalog_svc():
    api = MagicMock()
    logger = MagicMock()
    return ApiCatalogService(api=api, logger=logger)


class TestApiCatalogList:
    async def test_returns_list(self, catalog_svc):
        catalog_svc.api.list_api_catalog.return_value = [
            {"id": UUID1, "title": "API 1"}
        ]
        result = await catalog_svc.api_catalog_list(team_id=TEAM_ID)
        assert result == [{"id": UUID1, "title": "API 1"}]

    async def test_unwraps_data(self, catalog_svc):
        catalog_svc.api.list_api_catalog.return_value = {"data": [{"id": UUID1}]}
        result = await catalog_svc.api_catalog_list(team_id=TEAM_ID)
        assert result == [{"id": UUID1}]

    async def test_returns_empty_for_none(self, catalog_svc):
        catalog_svc.api.list_api_catalog.return_value = None
        result = await catalog_svc.api_catalog_list(team_id=TEAM_ID)
        assert result == []

    async def test_passes_filters(self, catalog_svc):
        catalog_svc.api.list_api_catalog.return_value = []
        await catalog_svc.api_catalog_list(team_id=TEAM_ID, limit=10)
        catalog_svc.api.list_api_catalog.assert_called_once_with(
            team_id=TEAM_ID, limit=10
        )

    async def test_strips_none_filters(self, catalog_svc):
        catalog_svc.api.list_api_catalog.return_value = []
        await catalog_svc.api_catalog_list(team_id=TEAM_ID, limit=10, query=None)
        catalog_svc.api.list_api_catalog.assert_called_once_with(
            team_id=TEAM_ID, limit=10
        )


class TestApiCatalogGet:
    async def test_returns_dict(self, catalog_svc):
        catalog_svc.api.get_api_catalog.return_value = {
            "id": UUID1,
            "title": "My API",
        }
        result = await catalog_svc.api_catalog_get(UUID1, team_id=TEAM_ID)
        assert result == {"id": UUID1, "title": "My API"}

    async def test_unwraps_data(self, catalog_svc):
        catalog_svc.api.get_api_catalog.return_value = {"data": {"id": UUID1}}
        result = await catalog_svc.api_catalog_get(UUID1, team_id=TEAM_ID)
        assert result == {"id": UUID1}

    async def test_returns_empty_for_none(self, catalog_svc):
        catalog_svc.api.get_api_catalog.return_value = None
        result = await catalog_svc.api_catalog_get(UUID1, team_id=TEAM_ID)
        assert result == {}


class TestApiCatalogSearch:
    async def test_returns_dict(self, catalog_svc):
        catalog_svc.api.search_api_catalog_semantic.return_value = {
            "results": [{"id": UUID1}],
            "total": 1,
        }
        result = await catalog_svc.api_catalog_search(
            query="auth", limit=5, team_id=TEAM_ID
        )
        assert result == {"results": [{"id": UUID1}], "total": 1}

    async def test_wraps_non_dict_in_data_key(self, catalog_svc):
        catalog_svc.api.search_api_catalog_semantic.return_value = [{"id": UUID1}]
        result = await catalog_svc.api_catalog_search(query="auth", team_id=TEAM_ID)
        assert result == {"data": [{"id": UUID1}]}

    async def test_default_limit_is_10(self, catalog_svc):
        catalog_svc.api.search_api_catalog_semantic.return_value = {}
        await catalog_svc.api_catalog_search(query="test", team_id=TEAM_ID)
        catalog_svc.api.search_api_catalog_semantic.assert_called_once_with(
            query="test", limit=10, team_id=TEAM_ID
        )

    async def test_unwraps_data_key_from_dict(self, catalog_svc):
        catalog_svc.api.search_api_catalog_semantic.return_value = {
            "data": {"results": []}
        }
        result = await catalog_svc.api_catalog_search(query="x", team_id=TEAM_ID)
        # _ensure_dict unwraps {"data": {...}} → {...}
        assert result == {"results": []}
