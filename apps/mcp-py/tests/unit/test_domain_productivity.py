"""Unit tests for allye_mcp.domain.productivity.ProductivityService."""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest

from allye_mcp.domain.productivity import (
    ProductivityService,
    _coerce_str_list,
    _ensure_iso_datetime,
    format_date,
)

TEAM_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"


@pytest.fixture()
def prod_svc():
    api = MagicMock()
    logger = MagicMock()
    return ProductivityService(api_client=api, logger=logger)


# ---- _ensure_iso_datetime ------------------------------------------------


class TestEnsureIsoDatetime:
    def test_date_only(self):
        result = _ensure_iso_datetime("2024-06-15")
        assert result.startswith("2024-06-15")

    def test_iso_with_z(self):
        result = _ensure_iso_datetime("2024-06-15T10:30:00Z")
        assert "2024-06-15" in result

    def test_iso_with_offset(self):
        result = _ensure_iso_datetime("2024-06-15T10:30:00+03:00")
        assert "2024-06-15" in result

    def test_empty_raises(self):
        with pytest.raises(ValueError, match="Data vazia"):
            _ensure_iso_datetime("")

    def test_whitespace_raises(self):
        with pytest.raises(ValueError, match="Data vazia"):
            _ensure_iso_datetime("   ")


# ---- _coerce_str_list ----------------------------------------------------


class TestCoerceStrList:
    def test_from_list(self):
        assert _coerce_str_list(["a", "b"], fallback_key="tags") == ["a", "b"]

    def test_from_dict_with_key(self):
        assert _coerce_str_list({"tags": ["a", "b"]}, fallback_key="tags") == ["a", "b"]

    def test_from_dict_with_data_fallback(self):
        assert _coerce_str_list({"data": ["a", "b"]}, fallback_key="categories") == [
            "a",
            "b",
        ]

    def test_from_none(self):
        assert _coerce_str_list(None, fallback_key="tags") == []

    def test_from_string(self):
        assert _coerce_str_list("not a list", fallback_key="tags") == []

    def test_converts_items_to_str(self):
        assert _coerce_str_list([1, 2, 3], fallback_key="x") == ["1", "2", "3"]


# ---- format_date (productivity local version) ----------------------------


class TestFormatDate:
    def test_formats_iso_date(self):
        assert format_date("2024-06-15T10:30:00Z") == "2024-06-15"

    def test_none_returns_not_set(self):
        assert format_date(None) == "not set"

    def test_empty_returns_not_set(self):
        assert format_date("") == "not set"

    def test_invalid_returns_raw(self):
        assert format_date("bad-date") == "bad-date"


# ---- ProductivityService.create_todo -------------------------------------


class TestCreateTodo:
    async def test_creates_todo(self, prod_svc):
        prod_svc._api.create_todo_item.return_value = {"id": "t1", "title": "Task"}
        result = await prod_svc.create_todo(
            title="Task",
            content="Do stuff",
            status="pending",
            priority="medium",
            category="work",
            tags=["dev"],
            due_date="2024-12-31",
            team_id=TEAM_ID,
        )
        assert result == {"id": "t1", "title": "Task"}
        call_args = prod_svc._api.create_todo_item.call_args
        payload = call_args[0][0]
        assert payload["title"] == "Task"
        assert "dueDate" in payload  # converted from due_date
        assert call_args[1]["team_id"] == TEAM_ID

    async def test_strips_none_from_payload(self, prod_svc):
        prod_svc._api.create_todo_item.return_value = {"id": "t1"}
        await prod_svc.create_todo(
            title="T",
            content="C",
            status="pending",
            priority="low",
            category=None,
            tags=[],
            due_date="2024-01-01",
            team_id=TEAM_ID,
        )
        payload = prod_svc._api.create_todo_item.call_args[0][0]
        assert "category" not in payload


# ---- ProductivityService.list_todos --------------------------------------


class TestListTodos:
    async def test_returns_list(self, prod_svc):
        prod_svc._api.list_todo_items.return_value = [{"id": "t1"}]
        result = await prod_svc.list_todos(limit=10, offset=0, team_id=TEAM_ID)
        assert result == [{"id": "t1"}]

    async def test_unwraps_dict_with_key(self, prod_svc):
        prod_svc._api.list_todo_items.return_value = {"todo_items": [{"id": "t1"}]}
        result = await prod_svc.list_todos(limit=10, offset=0, team_id=TEAM_ID)
        assert result == [{"id": "t1"}]

    async def test_unwraps_items_key(self, prod_svc):
        prod_svc._api.list_todo_items.return_value = {"items": [{"id": "t1"}]}
        result = await prod_svc.list_todos(limit=10, offset=0, team_id=TEAM_ID)
        assert result == [{"id": "t1"}]

    async def test_unwraps_data_key(self, prod_svc):
        prod_svc._api.list_todo_items.return_value = {"data": [{"id": "t1"}]}
        result = await prod_svc.list_todos(limit=10, offset=0, team_id=TEAM_ID)
        assert result == [{"id": "t1"}]

    async def test_strips_none_params(self, prod_svc):
        prod_svc._api.list_todo_items.return_value = []
        await prod_svc.list_todos(
            limit=10, offset=0, status=None, priority=None, team_id=TEAM_ID
        )
        call_kwargs = prod_svc._api.list_todo_items.call_args[1]
        assert "status" not in call_kwargs
        assert "priority" not in call_kwargs


# ---- ProductivityService.get_todo ----------------------------------------


class TestGetTodo:
    async def test_gets_todo(self, prod_svc):
        prod_svc._api.get_todo_item.return_value = {"id": "t1", "title": "Task"}
        result = await prod_svc.get_todo("t1", team_id=TEAM_ID)
        assert result == {"id": "t1", "title": "Task"}
        prod_svc._api.get_todo_item.assert_called_once_with("t1", team_id=TEAM_ID)


# ---- ProductivityService.update_todo ------------------------------------


class TestUpdateTodo:
    async def test_updates_todo(self, prod_svc):
        prod_svc._api.update_todo_item.return_value = {"id": "t1"}
        result = await prod_svc.update_todo("t1", team_id=TEAM_ID, title="Updated")
        assert result == {"id": "t1"}
        prod_svc._api.update_todo_item.assert_called_once_with(
            "t1", {"title": "Updated"}, team_id=TEAM_ID
        )

    async def test_converts_due_date(self, prod_svc):
        prod_svc._api.update_todo_item.return_value = {"id": "t1"}
        await prod_svc.update_todo("t1", team_id=TEAM_ID, due_date="2024-12-31")
        payload = prod_svc._api.update_todo_item.call_args[0][1]
        assert "dueDate" in payload
        assert "due_date" not in payload

    async def test_raises_on_empty_fields(self, prod_svc):
        with pytest.raises(ValueError, match="No field was given"):
            await prod_svc.update_todo("t1", team_id=TEAM_ID)


# ---- ProductivityService.delete_todo ------------------------------------


class TestDeleteTodo:
    async def test_deletes_todo(self, prod_svc):
        prod_svc._api.delete_todo_item.return_value = None
        await prod_svc.delete_todo("t1", team_id=TEAM_ID)
        prod_svc._api.delete_todo_item.assert_called_once_with("t1", team_id=TEAM_ID)


# ---- ProductivityService.stats -------------------------------------------


class TestStats:
    async def test_returns_dict(self, prod_svc):
        prod_svc._api.get_todo_stats.return_value = {"total": 5}
        result = await prod_svc.stats(team_id=TEAM_ID)
        assert result == {"total": 5}

    async def test_returns_empty_for_none(self, prod_svc):
        prod_svc._api.get_todo_stats.return_value = None
        result = await prod_svc.stats(team_id=TEAM_ID)
        assert result == {}


# ---- ProductivityService.search ------------------------------------------


class TestSearch:
    async def test_returns_results(self, prod_svc):
        prod_svc._api.search_todo_items.return_value = [{"id": "t1"}]
        result = await prod_svc.search("bug", limit=10, offset=0, team_id=TEAM_ID)
        assert result == [{"id": "t1"}]


# ---- ProductivityService.overdue -----------------------------------------


class TestOverdue:
    async def test_returns_list(self, prod_svc):
        prod_svc._api.list_todo_overdue.return_value = [{"id": "t1"}]
        result = await prod_svc.overdue(team_id=TEAM_ID)
        assert result == [{"id": "t1"}]

    async def test_unwraps_dict(self, prod_svc):
        prod_svc._api.list_todo_overdue.return_value = {"todos": [{"id": "t1"}]}
        result = await prod_svc.overdue(team_id=TEAM_ID)
        assert result == [{"id": "t1"}]


# ---- ProductivityService.upcoming ---------------------------------------


class TestUpcoming:
    async def test_returns_list(self, prod_svc):
        prod_svc._api.list_todo_upcoming.return_value = [{"id": "t1"}]
        result = await prod_svc.upcoming(days=7, team_id=TEAM_ID)
        assert result == [{"id": "t1"}]

    async def test_passes_days(self, prod_svc):
        prod_svc._api.list_todo_upcoming.return_value = []
        await prod_svc.upcoming(days=14, team_id=TEAM_ID)
        prod_svc._api.list_todo_upcoming.assert_called_once_with(
            days=14, team_id=TEAM_ID
        )


# ---- ProductivityService.categories & tags --------------------------------


class TestCategoriesAndTags:
    async def test_categories_from_list(self, prod_svc):
        prod_svc._api.get_todo_categories.return_value = ["work", "personal"]
        result = await prod_svc.categories(team_id=TEAM_ID)
        assert result == ["work", "personal"]

    async def test_categories_from_dict(self, prod_svc):
        prod_svc._api.get_todo_categories.return_value = {"categories": ["work"]}
        result = await prod_svc.categories(team_id=TEAM_ID)
        assert result == ["work"]

    async def test_tags_from_list(self, prod_svc):
        prod_svc._api.get_todo_tags.return_value = ["urgent", "bug"]
        result = await prod_svc.tags(team_id=TEAM_ID)
        assert result == ["urgent", "bug"]

    async def test_tags_from_dict(self, prod_svc):
        prod_svc._api.get_todo_tags.return_value = {"tags": ["urgent"]}
        result = await prod_svc.tags(team_id=TEAM_ID)
        assert result == ["urgent"]


# ---- ProductivityService.format_todo ------------------------------------


class TestFormatTodo:
    def test_formats_basic_todo(self):
        item = {
            "title": "My Task",
            "id": "t1",
            "status": "pending",
            "priority": "high",
            "category": "work",
            "dueDate": "2024-12-31T00:00:00Z",
            "createdAt": "2024-01-01T00:00:00Z",
        }
        result = ProductivityService.format_todo(item)
        assert "My Task" in result
        assert "t1" in result
        assert "pending" in result
        assert "high" in result
        assert "work" in result

    def test_formats_completed_todo(self):
        item = {
            "title": "Done",
            "id": "t2",
            "status": "completed",
            "priority": "low",
            "completedAt": "2024-06-15T00:00:00Z",
        }
        result = ProductivityService.format_todo(item)
        assert "Completed at:" in result

    def test_formats_with_content(self):
        item = {
            "title": "Task",
            "id": "t3",
            "status": "pending",
            "priority": "medium",
            "content": "## Details\nSome markdown",
        }
        result = ProductivityService.format_todo(item, show_content=True)
        assert "**Content:**" in result
        assert "## Details" in result

    def test_skips_content_when_disabled(self):
        item = {
            "title": "Task",
            "id": "t3",
            "status": "pending",
            "priority": "medium",
            "content": "Details",
        }
        result = ProductivityService.format_todo(item, show_content=False)
        assert "Content:" not in result

    def test_handles_missing_fields(self):
        item = {}
        result = ProductivityService.format_todo(item)
        assert "No title" in result
        assert "N/A" in result


# ---- ALY-146: today/offset in a timezone ---------------------------------

from datetime import datetime, timezone  # noqa: E402

from allye_mcp.domain.productivity import today_in  # noqa: E402
from allye_mcp.infrastructure.allye_api.client import AllyeApiError  # noqa: E402


def _utc(*args):
    return datetime(*args, tzinfo=timezone.utc)


class TestTodayIn:
    def test_sao_paulo_late_evening_is_still_previous_local_day(self):
        # 02:30Z on the 18th is 23:30 on the 17th in UTC-3
        assert today_in("America/Sao_Paulo", now=_utc(2026, 10, 18, 2, 30)) == (
            "2026-10-17",
            -180,
        )

    def test_utc_default(self):
        assert today_in(now=_utc(2026, 10, 18, 2, 30)) == ("2026-10-18", 0)
        assert today_in("UTC", now=_utc(2026, 10, 18, 23, 59)) == ("2026-10-18", 0)

    def test_none_means_utc(self):
        assert today_in(None, now=_utc(2026, 1, 1, 0, 0)) == ("2026-01-01", 0)

    def test_kiritimati_is_plus_840_and_ahead_of_utc_date(self):
        assert today_in("Pacific/Kiritimati", now=_utc(2026, 10, 18, 10, 30)) == (
            "2026-10-19",
            840,
        )

    def test_fractional_offset(self):
        assert today_in("Asia/Kolkata", now=_utc(2026, 10, 18, 12, 0)) == (
            "2026-10-18",
            330,
        )

    def test_lisbon_spring_forward_day_uses_noon_offset(self):
        # 2026-03-29: clocks jump at 01:00Z, so local noon is WEST (+60)
        assert today_in("Europe/Lisbon", now=_utc(2026, 3, 29, 0, 30)) == (
            "2026-03-29",
            60,
        )
        assert today_in("Europe/Lisbon", now=_utc(2026, 3, 28, 12, 0)) == (
            "2026-03-28",
            0,
        )

    def test_lisbon_fall_back_day_uses_noon_offset(self):
        # 2026-10-25: at 00:30Z it is still WEST, but local noon is WET (0)
        assert today_in("Europe/Lisbon", now=_utc(2026, 10, 25, 0, 30)) == (
            "2026-10-25",
            0,
        )

    def test_new_york_dst_days(self):
        # 2026-03-08 spring forward at 07:00Z, noon is EDT
        assert today_in("America/New_York", now=_utc(2026, 3, 8, 6, 0)) == (
            "2026-03-08",
            -240,
        )
        # 2026-11-01 fall back: the day starts EDT, noon is EST
        assert today_in("America/New_York", now=_utc(2026, 11, 1, 5, 0)) == (
            "2026-11-01",
            -300,
        )

    def test_default_clock_is_real_now(self):
        today, offset = today_in("UTC")
        assert len(today) == 10 and offset == 0

    @pytest.mark.parametrize(
        "bad",
        ["Mars/Phobos", "", "   ", "../x", "/etc/passwd", "America\\Sao_Paulo", 3],
    )
    def test_unknown_timezone_is_an_input_error_never_utc(self, bad):
        with pytest.raises(ValueError) as exc:
            today_in(bad, now=_utc(2026, 10, 18, 2, 30))
        assert str(exc.value) == (
            f"Unknown timezone '{bad}'. Use an IANA name like America/Sao_Paulo."
        )


# ---- ALY-146: buckets and views -------------------------------------------


@pytest.fixture()
def clocked_svc():
    api = MagicMock()
    svc = ProductivityService(
        api_client=api,
        logger=MagicMock(),
        clock=lambda: _utc(2026, 10, 18, 2, 30),
    )
    return svc


class TestTodoBuckets:
    async def test_sends_today_and_offset_without_team(self, clocked_svc):
        clocked_svc._api.get_todo_buckets.return_value = {"upcoming": 1}
        result = await clocked_svc.todo_buckets(timezone="America/Sao_Paulo")
        assert result == {"upcoming": 1}
        clocked_svc._api.get_todo_buckets.assert_called_once_with(
            today="2026-10-17", utc_offset=-180
        )

    async def test_bad_timezone_makes_no_request(self, clocked_svc):
        with pytest.raises(ValueError, match="Unknown timezone 'Nope'"):
            await clocked_svc.todo_buckets(timezone="Nope")
        clocked_svc._api.get_todo_buckets.assert_not_called()

    async def test_none_result_is_empty_dict(self, clocked_svc):
        clocked_svc._api.get_todo_buckets.return_value = None
        assert await clocked_svc.todo_buckets() == {}


class TestListTodoView:
    async def test_passes_filters_today_and_no_offset(self, clocked_svc):
        clocked_svc._api.list_todo_view.return_value = {
            "items": [{"id": "t1"}],
            "next_cursor": "abc",
        }
        page = await clocked_svc.list_todo_view(
            "today",
            timezone="Pacific/Kiritimati",
            limit=5,
            cursor="c0",
            sort="priority",
            q="ab",
            priority="high",
            tag="work",
            category="docs",
            spec_key="ALY-1",
            team_id=TEAM_ID,
        )
        assert page == {"items": [{"id": "t1"}], "next_cursor": "abc"}
        clocked_svc._api.list_todo_view.assert_called_once_with(
            "today",
            today="2026-10-18",
            limit=5,
            cursor="c0",
            sort="priority",
            q="ab",
            priority="high",
            tag="work",
            category="docs",
            spec="ALY-1",
        )

    async def test_omits_unset_filters(self, clocked_svc):
        clocked_svc._api.list_todo_view.return_value = {"items": []}
        page = await clocked_svc.list_todo_view("someday")
        assert page == {"items": [], "next_cursor": None}
        clocked_svc._api.list_todo_view.assert_called_once_with(
            "someday", today="2026-10-18"
        )

    async def test_unknown_bucket_rejected_before_request(self, clocked_svc):
        with pytest.raises(ValueError, match="bucket"):
            await clocked_svc.list_todo_view("nope")
        clocked_svc._api.list_todo_view.assert_not_called()

    async def test_bad_timezone_rejected_before_request(self, clocked_svc):
        with pytest.raises(ValueError, match="Unknown timezone"):
            await clocked_svc.list_todo_view("today", timezone="../x")
        clocked_svc._api.list_todo_view.assert_not_called()


class TestListTodosBySpec:
    async def test_spec_key_maps_to_spec(self, prod_svc):
        prod_svc._api.list_todo_items.return_value = []
        await prod_svc.list_todos(limit=10, offset=0, spec_key="ALY-146")
        kwargs = prod_svc._api.list_todo_items.call_args[1]
        assert kwargs["spec"] == "ALY-146"
        assert "spec_key" not in kwargs


# ---- ALY-146: move and checklist ------------------------------------------


class TestMoveAndChecklist:
    async def test_move(self, prod_svc):
        prod_svc._api.move_todo_item.return_value = {"todo": {"id": "t1"}}
        result = await prod_svc.move_todo("t1", after_id="t2")
        assert result == {"todo": {"id": "t1"}}
        prod_svc._api.move_todo_item.assert_called_once_with(
            "t1", before_id=None, after_id="t2"
        )

    async def test_add_item(self, prod_svc):
        prod_svc._api.add_todo_checklist_item.return_value = {"id": "i1"}
        assert await prod_svc.add_checklist_item("t1", text="x") == {"id": "i1"}
        prod_svc._api.add_todo_checklist_item.assert_called_once_with("t1", text="x")

    async def test_update_item(self, prod_svc):
        prod_svc._api.update_todo_checklist_item.return_value = {"id": "i1"}
        await prod_svc.update_checklist_item("t1", "i1", done=True)
        prod_svc._api.update_todo_checklist_item.assert_called_once_with(
            "t1", "i1", text=None, done=True
        )

    async def test_remove_item(self, prod_svc):
        prod_svc._api.remove_todo_checklist_item.return_value = None
        assert await prod_svc.remove_checklist_item("t1", "i1") is None
        prod_svc._api.remove_todo_checklist_item.assert_called_once_with("t1", "i1")


# ---- ALY-146: create/update with scheduling, spec and checklist ----------


def _create_kwargs(**over):
    base = dict(
        title="T",
        content="C",
        status="pending",
        priority="low",
        category=None,
        tags=[],
    )
    base.update(over)
    return base


class TestCreateTodoV2:
    async def test_scheduled_for_and_spec_key_in_payload(self, prod_svc):
        prod_svc._api.create_todo_item.return_value = {"id": "t1"}
        await prod_svc.create_todo(
            **_create_kwargs(scheduled_for="2026-10-20", spec_key="ALY-1")
        )
        payload = prod_svc._api.create_todo_item.call_args[0][0]
        assert payload["scheduledFor"] == "2026-10-20"
        assert payload["specKey"] == "ALY-1"
        assert "dueDate" not in payload

    async def test_due_date_alone_unchanged(self, prod_svc):
        prod_svc._api.create_todo_item.return_value = {"id": "t1"}
        await prod_svc.create_todo(**_create_kwargs(due_date="2026-10-20"))
        payload = prod_svc._api.create_todo_item.call_args[0][0]
        assert payload["dueDate"].startswith("2026-10-20")
        assert "scheduledFor" not in payload

    async def test_same_day_due_and_scheduled_both_sent(self, prod_svc):
        prod_svc._api.create_todo_item.return_value = {"id": "t1"}
        await prod_svc.create_todo(
            **_create_kwargs(
                due_date="2026-10-20T10:00:00Z", scheduled_for="2026-10-20"
            )
        )
        payload = prod_svc._api.create_todo_item.call_args[0][0]
        assert payload["scheduledFor"] == "2026-10-20"
        assert "dueDate" in payload

    async def test_conflicting_dates_rejected_before_any_request(self, prod_svc):
        with pytest.raises(ValueError, match="due_date and scheduled_for"):
            await prod_svc.create_todo(
                **_create_kwargs(due_date="2026-10-21", scheduled_for="2026-10-20")
            )
        prod_svc._api.create_todo_item.assert_not_called()

    async def test_bad_scheduled_for_rejected(self, prod_svc):
        with pytest.raises(ValueError, match="scheduled_for"):
            await prod_svc.create_todo(**_create_kwargs(scheduled_for="20/10/2026"))
        prod_svc._api.create_todo_item.assert_not_called()

    async def test_checklist_created_sequentially_after_todo(self, prod_svc):
        prod_svc._api.create_todo_item.return_value = {"id": "t1", "title": "T"}
        prod_svc._api.add_todo_checklist_item.side_effect = [
            {"id": "i1", "text": "a"},
            {"id": "i2", "text": "b"},
        ]
        result = await prod_svc.create_todo(**_create_kwargs(checklist=["a", "b"]))
        assert [
            c.args for c in prod_svc._api.add_todo_checklist_item.call_args_list
        ] == [
            ("t1",),
            ("t1",),
        ]
        assert [
            c.kwargs["text"]
            for c in prod_svc._api.add_todo_checklist_item.call_args_list
        ] == ["a", "b"]
        assert result["id"] == "t1"
        assert [i["id"] for i in result["checklist"]] == ["i1", "i2"]
        assert "checklist_error" not in result
        payload = prod_svc._api.create_todo_item.call_args[0][0]
        assert "checklist" not in payload

    async def test_checklist_failure_stops_and_reports_added_items(self, prod_svc):
        prod_svc._api.create_todo_item.return_value = {"id": "t1"}
        prod_svc._api.add_todo_checklist_item.side_effect = [
            {"id": "i1", "text": "a"},
            AllyeApiError("limit reached", status_code=409),
            {"id": "i3", "text": "c"},
        ]
        result = await prod_svc.create_todo(**_create_kwargs(checklist=["a", "b", "c"]))
        assert prod_svc._api.add_todo_checklist_item.call_count == 2
        assert result["id"] == "t1"
        assert [i["id"] for i in result["checklist"]] == ["i1"]
        assert result["checklist_error"]["index"] == 1
        assert "limit reached" in result["checklist_error"]["message"]

    async def test_bad_checklist_shapes_rejected_before_any_request(self, prod_svc):
        for bad in ([""], [3], "abc", ["ok", None]):
            with pytest.raises(ValueError, match="checklist"):
                await prod_svc.create_todo(**_create_kwargs(checklist=bad))
        prod_svc._api.create_todo_item.assert_not_called()


class TestUpdateTodoV2:
    async def test_sends_only_changed_scheduling_fields(self, prod_svc):
        prod_svc._api.update_todo_item.return_value = {"id": "t1"}
        await prod_svc.update_todo("t1", scheduled_for="2026-10-20", spec_key="ALY-1")
        payload = prod_svc._api.update_todo_item.call_args[0][1]
        assert payload == {"scheduledFor": "2026-10-20", "specKey": "ALY-1"}

    async def test_clear_sends_null(self, prod_svc):
        prod_svc._api.update_todo_item.return_value = {"id": "t1"}
        await prod_svc.update_todo("t1", clear=["scheduled_for", "spec_key"])
        payload = prod_svc._api.update_todo_item.call_args[0][1]
        assert payload == {"scheduledFor": None, "specKey": None}

    async def test_clear_and_set_same_field_rejected(self, prod_svc):
        with pytest.raises(ValueError, match="scheduled_for"):
            await prod_svc.update_todo(
                "t1", scheduled_for="2026-10-20", clear=["scheduled_for"]
            )
        prod_svc._api.update_todo_item.assert_not_called()

    async def test_unknown_clear_field_rejected(self, prod_svc):
        with pytest.raises(ValueError, match="clear"):
            await prod_svc.update_todo("t1", clear=["title"])
        prod_svc._api.update_todo_item.assert_not_called()

    async def test_conflicting_dates_rejected_before_request(self, prod_svc):
        with pytest.raises(ValueError, match="due_date and scheduled_for"):
            await prod_svc.update_todo(
                "t1", due_date="2026-10-21T00:00:00Z", scheduled_for="2026-10-20"
            )
        prod_svc._api.update_todo_item.assert_not_called()


class TestMedicAdvisoryFixes:
    async def test_clear_accepts_spec_alias(self, prod_svc):
        prod_svc._api.update_todo_item.return_value = {"id": "t1"}
        await prod_svc.update_todo("t1", clear=["spec"])
        assert prod_svc._api.update_todo_item.call_args[0][1] == {"specKey": None}

    async def test_clear_spec_and_set_spec_key_rejected(self, prod_svc):
        with pytest.raises(ValueError, match="spec"):
            await prod_svc.update_todo("t1", spec_key="ALY-1", clear=["spec"])
        prod_svc._api.update_todo_item.assert_not_called()

    async def test_clear_scheduled_for_with_due_date_rejected(self, prod_svc):
        with pytest.raises(ValueError, match="due_date"):
            await prod_svc.update_todo(
                "t1", due_date="2026-10-20", clear=["scheduled_for"]
            )
        prod_svc._api.update_todo_item.assert_not_called()

    async def test_clear_entries_and_spec_key_must_be_strings(self, prod_svc):
        for bad in ([1], [["spec"]], [None]):
            with pytest.raises(ValueError, match="clear"):
                await prod_svc.update_todo("t1", clear=bad)
        with pytest.raises(ValueError, match="spec_key"):
            await prod_svc.update_todo("t1", spec_key=["ALY-1"])
        with pytest.raises(ValueError, match="spec_key"):
            await prod_svc.create_todo(**_create_kwargs(spec_key={"a": 1}))
        prod_svc._api.update_todo_item.assert_not_called()
        prod_svc._api.create_todo_item.assert_not_called()

    async def test_unexpected_checklist_exception_keeps_created_id(self, prod_svc):
        prod_svc._api.create_todo_item.return_value = {"id": "t1"}
        prod_svc._api.add_todo_checklist_item.side_effect = [
            {"id": "i1", "text": "a"},
            RuntimeError("boom"),
        ]
        result = await prod_svc.create_todo(**_create_kwargs(checklist=["a", "b"]))
        assert result["id"] == "t1"
        assert [i["id"] for i in result["checklist"]] == ["i1"]
        assert result["checklist_error"]["index"] == 1

    async def test_non_dict_create_result_with_checklist_is_safe(self, prod_svc):
        prod_svc._api.create_todo_item.return_value = None
        result = await prod_svc.create_todo(**_create_kwargs(checklist=["a"]))
        prod_svc._api.add_todo_checklist_item.assert_not_called()
        assert result["checklist"] == []
        assert result["checklist_error"]["index"] == 0


# ---- ALY-146: formatting ---------------------------------------------------


class TestFormatTodoV2:
    def test_existing_output_unchanged_for_legacy_item(self):
        item = {"title": "A", "id": "t1", "status": "pending", "priority": "low"}
        out = ProductivityService.format_todo(item)
        for marker in ("Scheduled", "Closed at", "Checklist", "Spec"):
            assert marker not in out

    def test_scheduled_closed_checklist_and_spec(self):
        item = {
            "title": "A",
            "id": "t1",
            "status": "completed",
            "priority": "low",
            "scheduled_for": "2026-10-20",
            "closed_at": "2026-10-21T10:00:00.000Z",
            "checklist_total": 3,
            "checklist_done": 1,
            "spec": {"state": "ok", "key": "ALY-145", "title": "Secret title"},
        }
        out = ProductivityService.format_todo(item)
        assert "Scheduled for: 2026-10-20" in out
        assert "Closed at: 2026-10-21" in out
        assert "Checklist: 1/3 done" in out
        assert "Spec: ALY-145" in out
        assert "Secret title" not in out

    def test_unavailable_spec_shows_no_key(self):
        item = {
            "title": "A",
            "id": "t1",
            "status": "pending",
            "spec": {"state": "unavailable", "key": "LEAK-1", "title": "LEAK"},
        }
        out = ProductivityService.format_todo(item)
        assert "spec unavailable" in out
        assert "LEAK" not in out

    def test_checklist_items_listed_when_present(self):
        item = {
            "title": "A",
            "id": "t1",
            "status": "pending",
            "checklist": [
                {"id": "i1", "text": "one", "done": True},
                {"id": "i2", "text": "two", "done": False},
            ],
        }
        out = ProductivityService.format_todo(item)
        assert "Checklist: 1/2 done" in out
        assert "[x] one (id: i1)" in out
        assert "[ ] two (id: i2)" in out


class TestFormatViews:
    def test_buckets_output(self):
        out = ProductivityService.format_buckets(
            {
                "today": {
                    "total": 7,
                    "overdue": 2,
                    "now": 1,
                    "later": 4,
                    "closed_today": 3,
                },
                "upcoming": 12,
                "someday": 5,
                "logbook": 240,
            }
        )
        assert "Today: 7" in out
        assert "now 1" in out and "overdue 2" in out and "later 4" in out
        assert "closed today 3" in out
        assert "Upcoming: 12" in out
        assert "Someday: 5" in out
        assert "Logbook: 240" in out

    def test_view_page_with_next_cursor_instructions(self):
        page = {
            "items": [{"title": "A", "id": "t1", "status": "pending"}],
            "next_cursor": "CURSOR123",
        }
        out = ProductivityService.format_view_page(
            page, bucket="today", sort="priority", timezone="America/Sao_Paulo"
        )
        assert "A" in out
        assert "todo_list" in out
        assert "cursor=CURSOR123" in out
        assert "bucket=today" in out
        assert "sort=priority" in out
        assert "timezone=America/Sao_Paulo" in out

    def test_view_page_last_page_has_no_instructions(self):
        out = ProductivityService.format_view_page(
            {"items": [{"title": "A", "id": "t1"}], "next_cursor": None},
            bucket="today",
        )
        assert "cursor" not in out

    def test_empty_view(self):
        out = ProductivityService.format_view_page(
            {"items": [], "next_cursor": None}, bucket="logbook"
        )
        assert "No todos" in out
