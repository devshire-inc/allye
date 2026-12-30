"""Unit tests for allye_mcp.domain._service_base helpers and ServiceBase class."""

from __future__ import annotations

from unittest.mock import MagicMock

from allye_mcp.domain._service_base import (
    ServiceBase,
    _ensure_dict,
    _ensure_list,
    _format_date,
    _strip_none,
)

# ---- _strip_none ----------------------------------------------------------


class TestStripNone:
    def test_removes_none_values(self):
        assert _strip_none({"a": 1, "b": None}) == {"a": 1}

    def test_removes_empty_strings(self):
        assert _strip_none({"a": 1, "b": ""}) == {"a": 1}

    def test_keeps_zero(self):
        assert _strip_none({"a": 0, "b": None}) == {"a": 0}

    def test_keeps_false(self):
        assert _strip_none({"a": False, "b": None}) == {"a": False}

    def test_keeps_empty_list(self):
        assert _strip_none({"a": [], "b": None}) == {"a": []}

    def test_empty_dict_returns_empty(self):
        assert _strip_none({}) == {}

    def test_all_none(self):
        assert _strip_none({"a": None, "b": "", "c": None}) == {}

    def test_no_none(self):
        data = {"a": 1, "b": "hello", "c": True}
        assert _strip_none(data) == data


# ---- _format_date ---------------------------------------------------------


class TestFormatDate:
    def test_iso_date_with_z(self):
        assert _format_date("2024-01-15T10:30:00Z") == "15/01/2024"

    def test_iso_date_with_timezone(self):
        assert _format_date("2024-12-25T08:00:00+03:00") == "25/12/2024"

    def test_iso_date_no_timezone(self):
        assert _format_date("2024-06-01T00:00:00") == "01/06/2024"

    def test_none_returns_nao_definido(self):
        assert _format_date(None) == "not set"

    def test_empty_string_returns_nao_definido(self):
        assert _format_date("") == "not set"

    def test_invalid_format_returns_raw_value(self):
        assert _format_date("not-a-date") == "not-a-date"

    def test_date_only_string(self):
        # datetime.fromisoformat supports "2024-01-15" in Python 3.11+
        result = _format_date("2024-01-15")
        assert result == "15/01/2024"


# ---- _ensure_list ----------------------------------------------------------


class TestEnsureList:
    def test_list_of_dicts(self):
        data = [{"id": 1}, {"id": 2}]
        assert _ensure_list(data) == data

    def test_dict_with_data_key(self):
        data = {"data": [{"id": 1}, {"id": 2}]}
        assert _ensure_list(data) == [{"id": 1}, {"id": 2}]

    def test_empty_list(self):
        assert _ensure_list([]) == []

    def test_none_returns_empty(self):
        assert _ensure_list(None) == []

    def test_string_returns_empty(self):
        assert _ensure_list("hello") == []

    def test_int_returns_empty(self):
        assert _ensure_list(42) == []

    def test_list_filters_non_dicts(self):
        data = [{"id": 1}, "invalid", 42, {"id": 2}]
        assert _ensure_list(data) == [{"id": 1}, {"id": 2}]

    def test_dict_with_data_filters_non_dicts(self):
        data = {"data": [{"id": 1}, "bad", None]}
        assert _ensure_list(data) == [{"id": 1}]

    def test_dict_without_data_key(self):
        data = {"items": [{"id": 1}]}
        assert _ensure_list(data) == []

    def test_dict_with_non_list_data(self):
        data = {"data": "not a list"}
        assert _ensure_list(data) == []


# ---- _ensure_dict ----------------------------------------------------------


class TestEnsureDict:
    def test_dict_without_data_key(self):
        data = {"id": 1, "name": "test"}
        assert _ensure_dict(data) == data

    def test_dict_with_data_key(self):
        data = {"data": {"id": 1, "name": "test"}}
        assert _ensure_dict(data) == {"id": 1, "name": "test"}

    def test_none_returns_empty(self):
        assert _ensure_dict(None) == {}

    def test_string_returns_empty(self):
        assert _ensure_dict("hello") == {}

    def test_int_returns_empty(self):
        assert _ensure_dict(42) == {}

    def test_list_returns_empty(self):
        assert _ensure_dict([1, 2, 3]) == {}

    def test_dict_with_data_list_returns_whole_dict(self):
        data = {"data": [1, 2, 3]}
        assert _ensure_dict(data) == data

    def test_dict_with_data_none_returns_whole_dict(self):
        data = {"data": None, "other": "value"}
        assert _ensure_dict(data) == data

    def test_empty_dict(self):
        assert _ensure_dict({}) == {}


# ---- ServiceBase -----------------------------------------------------------


class TestServiceBase:
    async def test_call_delegates_to_function(self):
        svc = ServiceBase()
        mock_fn = MagicMock(return_value={"id": 1})
        result = await svc._call(mock_fn, "arg1", key="val")
        mock_fn.assert_called_once_with("arg1", key="val")
        assert result == {"id": 1}

    async def test_call_list_returns_list_from_list(self):
        svc = ServiceBase()
        mock_fn = MagicMock(return_value=[{"id": 1}, {"id": 2}])
        result = await svc._call_list(mock_fn)
        assert result == [{"id": 1}, {"id": 2}]

    async def test_call_list_unwraps_data_key(self):
        svc = ServiceBase()
        mock_fn = MagicMock(return_value={"data": [{"id": 1}]})
        result = await svc._call_list(mock_fn)
        assert result == [{"id": 1}]

    async def test_call_list_returns_empty_for_none(self):
        svc = ServiceBase()
        mock_fn = MagicMock(return_value=None)
        result = await svc._call_list(mock_fn)
        assert result == []

    async def test_call_dict_returns_dict(self):
        svc = ServiceBase()
        mock_fn = MagicMock(return_value={"id": 1, "name": "test"})
        result = await svc._call_dict(mock_fn)
        assert result == {"id": 1, "name": "test"}

    async def test_call_dict_unwraps_data_key(self):
        svc = ServiceBase()
        mock_fn = MagicMock(return_value={"data": {"id": 1}})
        result = await svc._call_dict(mock_fn)
        assert result == {"id": 1}

    async def test_call_dict_returns_empty_for_none(self):
        svc = ServiceBase()
        mock_fn = MagicMock(return_value=None)
        result = await svc._call_dict(mock_fn)
        assert result == {}

    async def test_call_passes_args_and_kwargs(self):
        svc = ServiceBase()
        mock_fn = MagicMock(return_value=[{"ok": True}])
        await svc._call_list(mock_fn, "a", "b", x=1)
        mock_fn.assert_called_once_with("a", "b", x=1)
