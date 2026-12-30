"""Unit tests for allye_mcp.domain.initialization.InitializationService."""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest

from allye_mcp.domain.initialization import InitializationData, InitializationService


@pytest.fixture()
def init_svc():
    api = MagicMock()
    logger = MagicMock()
    return InitializationService(api_client=api, logger=logger)


class TestGatherData:
    async def test_gathers_all_data(self, init_svc):
        init_svc._api.get_profile.return_value = {"user": {"id": "u1"}}
        init_svc._api.list_tasks.return_value = {
            "tasks": [{"id": "t1", "title": "Task"}]
        }
        init_svc._api.list_specs.return_value = {"data": [{"id": "s1"}]}

        result = await init_svc.gather_data()

        assert isinstance(result, InitializationData)
        assert result.profile == {"user": {"id": "u1"}}
        assert result.my_open_tasks == [{"id": "t1", "title": "Task"}]
        assert result.my_specs_in_review == [{"id": "s1"}]
        init_svc._api.list_tasks.assert_called_once_with(
            mine=True, include_done=False, include_cancelled=False, limit=10
        )
        init_svc._api.list_specs.assert_called_once_with(
            owner_id="u1", status="in_review", limit=10
        )

    async def test_requests_no_document_endpoint(self):
        """[AC-01]: nothing document-related is fetched."""
        api = MagicMock(
            spec_set=[
                "get_profile",
                "get_default_team",
                "list_tasks",
                "list_specs",
            ]
        )
        api.get_profile.return_value = {"user": {"id": "u1"}}
        api.get_default_team.return_value = None
        api.list_tasks.return_value = {"tasks": []}
        api.list_specs.return_value = {"specs": []}

        await InitializationService(api_client=api, logger=MagicMock()).gather_data()

        api.get_profile.assert_called_once_with()

    async def test_handles_api_error_gracefully(self, init_svc):
        init_svc._api.get_profile.side_effect = Exception("API down")
        init_svc._api.list_tasks.return_value = {"tasks": []}

        result = await init_svc.gather_data()

        assert result.profile is None
        init_svc._logger.warning.assert_called()

    async def test_handles_none_responses(self, init_svc):
        init_svc._api.get_profile.return_value = None
        init_svc._api.list_tasks.return_value = None

        result = await init_svc.gather_data()

        assert result.profile is None
        assert result.my_open_tasks == []
        assert result.my_specs_in_review == []
        init_svc._api.list_specs.assert_not_called()

    async def test_tasks_data_key(self, init_svc):
        init_svc._api.get_profile.return_value = {}
        init_svc._api.list_tasks.return_value = {"data": [{"id": "t1"}]}

        result = await init_svc.gather_data()

        # _extract_items tries "tasks" key first, then "data"
        assert result.my_open_tasks == [{"id": "t1"}]
        # No user id in the profile: specs-in-review lookup is skipped
        assert result.my_specs_in_review == []
        init_svc._api.list_specs.assert_not_called()


class TestExtractItems:
    def test_from_dict_with_key(self):
        result = InitializationService._extract_items(
            {"tasks": [{"name": "D"}]}, "tasks"
        )
        assert result == [{"name": "D"}]

    def test_from_dict_with_data_fallback(self):
        result = InitializationService._extract_items(
            {"data": [{"name": "D"}]}, "anything"
        )
        assert result == [{"name": "D"}]

    def test_from_list(self):
        result = InitializationService._extract_items(
            [{"name": "D"}, {"name": "E"}], "key"
        )
        assert result == [{"name": "D"}, {"name": "E"}]

    def test_from_none(self):
        assert InitializationService._extract_items(None, "key") == []

    def test_filters_non_dicts_from_list(self):
        result = InitializationService._extract_items([{"name": "D"}, "bad", 42], "key")
        assert result == [{"name": "D"}]

    def test_from_dict_no_matching_key(self):
        result = InitializationService._extract_items({"other": [{"name": "D"}]}, "key")
        assert result == []

    def test_from_string(self):
        assert InitializationService._extract_items("hello", "key") == []


class TestSafeCall:
    async def test_returns_result(self, init_svc):
        init_svc._api.some_method = MagicMock(return_value={"ok": True})
        result = await init_svc._safe_call(init_svc._api.some_method)
        assert result == {"ok": True}

    async def test_returns_none_on_error(self, init_svc):
        init_svc._api.some_method = MagicMock(side_effect=Exception("fail"))
        result = await init_svc._safe_call(init_svc._api.some_method)
        assert result is None
        init_svc._logger.warning.assert_called()
