from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest
from pydantic import ValidationError

from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.application.tools.productivity import (
    ProductivityRequest,
    ProductivityTool,
)


async def test_productivity_create_and_list(make_context, fake_productivity_api):
    context = make_context(fake_productivity_api, default_team="team-test-1")
    tool = ProductivityTool(context)

    create_req = ProductivityRequest(
        action="todo_create", title="Task", content="Detalhes", due_date="2024-12-31"
    )
    await tool.execute(create_req.model_dump(), context)

    list_req = ProductivityRequest(action="todo_list")
    result = await tool.execute(list_req.model_dump(), context)
    assert "Task" in result["content"][0]["text"]


async def test_productivity_create_without_due_date(
    make_context, fake_productivity_api
):
    """due_date is optional for todo_create (Bug A regression)."""
    context = make_context(fake_productivity_api, default_team="team-test-1")
    tool = ProductivityTool(context)

    create_req = ProductivityRequest(
        action="todo_create", title="NoDue", content="Sem prazo"
    )
    result = await tool.execute(create_req.model_dump(), context)
    assert "created successfully" in result["content"][0]["text"]

    list_req = ProductivityRequest(action="todo_list")
    listed = await tool.execute(list_req.model_dump(), context)
    assert "NoDue" in listed["content"][0]["text"]


async def test_productivity_create_requires_title_and_content(
    make_context, fake_productivity_api
):
    context = make_context(fake_productivity_api, default_team="team-test-1")
    tool = ProductivityTool(context)

    req = ProductivityRequest(action="todo_create", title="OnlyTitle")
    result = await tool.execute(req.model_dump(), context)
    assert "Provide title and content" in result["content"][0]["text"]


async def test_productivity_update_requires_id(make_context, fake_productivity_api):
    context = make_context(fake_productivity_api, default_team="team-test-1")
    tool = ProductivityTool(context)

    update_req = ProductivityRequest(action="todo_update")
    result = await tool.execute(update_req.model_dump(), context)
    assert "Provide the ID" in result["content"][0]["text"]


# ALY-14 BR-07 / AC-08: unknown top-level fields are rejected before any API call


@pytest.mark.parametrize("field,hint", [("teamId", "team_id"), ("bogus", None)])
async def test_unknown_field_is_rejected_without_api_call(make_context, field, hint):
    api = MagicMock()
    context = make_context(api, default_team="team-test-1")
    tool = ProductivityTool(context)

    with pytest.raises(ValueError) as raised:
        await tool.execute({"action": "todo_list", field: "x"}, context)

    message = str(raised.value)
    assert repr(field) in message
    assert "Allowed fields:" in message
    assert "`team_id`" in message
    if hint:
        assert f"did you mean `{hint}`?" in message
    assert api.mock_calls == []


def test_request_model_forbids_extra_fields():
    with pytest.raises(ValidationError):
        ProductivityRequest.model_validate({"action": "todo_list", "teamId": "x"})


# ---- ALY-16 team resolution (BR-02 writes, BR-11 reads) ----

_TEAMS = [
    {"id": "aaaaaaaa-0000-0000-0000-00000000000a", "name": "Alpha", "prefix": "ALP"},
    {"id": "bbbbbbbb-0000-0000-0000-00000000000b", "name": "Beta", "prefix": "BET"},
]


async def test_todo_reads_send_no_team_and_read_no_default(
    make_context, mock_api_client
):
    mock_api_client.get_default_team.return_value = _TEAMS[1]
    mock_api_client.list_todo_items.return_value = []
    mock_api_client.search_todo_items.return_value = []
    ctx = make_context(mock_api_client, user_teams=_TEAMS)
    tool = ProductivityTool(ctx)
    await tool.execute({"action": "todo_list", "status": "pending"}, ctx)
    await tool.execute({"action": "todo_search", "query": "x"}, ctx)
    assert mock_api_client.list_todo_items.call_args.kwargs["team_id"] is None
    assert mock_api_client.search_todo_items.call_args.kwargs["team_id"] is None
    mock_api_client.get_default_team.assert_not_called()


# ---- ALY-146: todos are per user, no team (AC-01, BR-01, BR-07) ----

_ID1 = "11111111-1111-1111-1111-111111111111"
_ID2 = "22222222-2222-2222-2222-222222222222"
_NOT_FOUND_TEXT = "No todo with that id in your list."
_ITEM_NOT_FOUND_TEXT = "No checklist item with that id in that todo."

_ALL_ARGS = {
    "todo_create": {"title": "T", "content": "C"},
    "todo_list": {},
    "todo_get": {"id": "11111111-1111-1111-1111-111111111111"},
    "todo_update": {"id": "11111111-1111-1111-1111-111111111111", "title": "N"},
    "todo_delete": {"id": "11111111-1111-1111-1111-111111111111"},
    "todo_stats": {},
    "todo_search": {"query": "x"},
    "todo_overdue": {},
    "todo_upcoming": {},
    "todo_categories": {},
    "todo_tags": {},
    "todo_buckets": {},
    "todo_move": {"id": _ID1, "after_id": _ID2},
    "todo_checklist_add": {"id": _ID1, "text": "step"},
    "todo_checklist_update": {"id": _ID1, "item_id": _ID2, "done": True},
    "todo_checklist_remove": {"id": _ID1, "item_id": _ID2},
}


def _todo_api():
    api = MagicMock()
    api.get_default_team.return_value = None
    api.create_todo_item.return_value = {"id": "t-1", "title": "T"}
    api.update_todo_item.return_value = {"id": "t-1", "title": "N"}
    for name in ("list_todo_items", "search_todo_items", "list_todo_overdue"):
        getattr(api, name).return_value = []
    api.list_todo_upcoming.return_value = []
    api.get_todo_item.return_value = {"id": "t-1", "title": "T"}
    api.get_todo_stats.return_value = {}
    api.get_todo_categories.return_value = []
    api.get_todo_tags.return_value = []
    api.get_todo_buckets.return_value = {}
    api.move_todo_item.return_value = {"todo": {"id": "t-1"}, "renumbered": False}
    api.add_todo_checklist_item.return_value = {"id": "i-1", "text": "step"}
    api.update_todo_checklist_item.return_value = {"id": "i-1", "text": "step"}
    api.remove_todo_checklist_item.return_value = None
    return api


@pytest.mark.parametrize("action", sorted(_ALL_ARGS))
async def test_every_todo_action_works_without_team_and_never_resolves_one(
    make_context, action
):
    api = _todo_api()
    ctx = make_context(api, user_teams=[])
    with patch(
        "allye_mcp.application.tools.productivity.resolve_team_id", create=True
    ) as resolver:
        result = await ProductivityTool(ctx).execute(
            {"action": action, **_ALL_ARGS[action]}, ctx
        )
    resolver.assert_not_called()
    api.get_default_team.assert_not_called()
    assert not result.get("isError")
    for call in api.mock_calls:
        assert call.kwargs.get("team_id") is None


async def test_team_id_is_accepted_but_ignored(make_context):
    api = _todo_api()
    ctx = make_context(api)
    team = "22222222-2222-2222-2222-222222222222"
    await ProductivityTool(ctx).execute(
        {"action": "todo_create", "title": "T", "content": "C", "team_id": team}, ctx
    )
    await ProductivityTool(ctx).execute({"action": "todo_list", "team_id": team}, ctx)
    assert api.create_todo_item.call_args.kwargs["team_id"] is None
    assert api.list_todo_items.call_args.kwargs["team_id"] is None


def test_no_request_field_can_carry_a_user_id():
    names = set(ProductivityRequest.model_fields)
    assert not {n for n in names if "user" in n or "owner" in n or "assignee" in n}
    with pytest.raises(ValidationError):
        ProductivityRequest.model_validate({"action": "todo_list", "user_id": "x"})


# ---- ALY-146: new request parameters (BR-03) ----


@pytest.mark.parametrize(
    "field,bad",
    [
        ("scheduled_for", ["2026-10-20"]),
        ("scheduled_for", "20/10/2026"),
        ("spec_key", ["ALY-1"]),
        ("spec_key", {"a": 1}),
        ("timezone", ["UTC"]),
        ("cursor", {"a": 1}),
        ("text", ["a"]),
        ("text", "x" * 201),
        ("done", "maybe"),
        ("item_id", ["x"]),
        ("before_id", "not-a-uuid"),
        ("bucket", "tomorrow"),
        ("clear", ["title"]),
        ("clear", "spec"),
        ("checklist", "abc"),
        ("checklist", [["a"]]),
        ("checklist", [""]),
        ("checklist", ["x" * 201]),
        ("checklist", ["a"] * 51),
    ],
)
def test_new_parameters_reject_bad_shapes(field, bad):
    with pytest.raises(ValidationError):
        ProductivityRequest.model_validate({"action": "todo_list", field: bad})


def test_new_parameters_accept_valid_values():
    req = ProductivityRequest.model_validate(
        {
            "action": "todo_list",
            "scheduled_for": "2026-10-20",
            "spec_key": "ALY-146",
            "clear": ["scheduled_for", "spec"],
            "bucket": "today",
            "timezone": "America/Sao_Paulo",
            "cursor": "abc",
            "before_id": "11111111-1111-1111-1111-111111111111",
            "after_id": "11111111-1111-1111-1111-111111111111",
            "item_id": "11111111-1111-1111-1111-111111111111",
            "text": "hi",
            "done": True,
            "checklist": ["a"] * 50,
        }
    )
    assert req.timezone == "America/Sao_Paulo"
    assert ProductivityRequest(action="todo_list").timezone == "UTC"


# ---- ALY-146: create (AC-02) ----


async def test_create_passes_schedule_spec_priority_and_checklist(make_context):
    api = _todo_api()
    api.create_todo_item.return_value = {
        "id": "t-1",
        "title": "T",
        "scheduled_for": "2026-10-20",
        "spec": {"state": "ok", "key": "ALY-146"},
    }
    api.add_todo_checklist_item.side_effect = [
        {"id": "i1", "text": "a", "done": False},
        {"id": "i2", "text": "b", "done": False},
    ]
    ctx = make_context(api)
    result = await ProductivityTool(ctx).execute(
        {
            "action": "todo_create",
            "title": "T",
            "content": "C",
            "scheduled_for": "2026-10-20",
            "spec_key": "ALY-146",
            "priority": "high",
            "checklist": ["a", "b"],
        },
        ctx,
    )
    payload = api.create_todo_item.call_args[0][0]
    assert payload["scheduledFor"] == "2026-10-20"
    assert payload["specKey"] == "ALY-146"
    assert payload["priority"] == "high"
    assert [c.kwargs["text"] for c in api.add_todo_checklist_item.call_args_list] == [
        "a",
        "b",
    ]
    out = result["content"][0]["text"]
    assert "Scheduled for: 2026-10-20" in out
    assert "Spec: ALY-146" in out
    assert "Checklist: 0/2 done" in out


async def test_create_partial_checklist_failure_lists_added_and_failed(make_context):
    api = _todo_api()
    api.add_todo_checklist_item.side_effect = [
        {"id": "i1", "text": "first", "done": False},
        AllyeApiError("limit reached", status_code=409),
    ]
    ctx = make_context(api)
    result = await ProductivityTool(ctx).execute(
        {
            "action": "todo_create",
            "title": "T",
            "content": "C",
            "checklist": ["first", "second", "third"],
        },
        ctx,
    )
    out = result["content"][0]["text"]
    assert (
        "todo created: t-1; do not recreate it, retry only the remaining items" in out
    )
    assert "first" in out and "second" in out and "third" in out
    assert "limit reached" in out
    assert api.add_todo_checklist_item.call_count == 2


async def test_create_date_conflict_is_an_input_error(make_context):
    api = _todo_api()
    ctx = make_context(api)
    result = await ProductivityTool(ctx).execute(
        {
            "action": "todo_create",
            "title": "T",
            "content": "C",
            "due_date": "2026-10-21",
            "scheduled_for": "2026-10-20",
        },
        ctx,
    )
    assert result["isError"] is True
    assert "same day" in result["content"][0]["text"]
    api.create_todo_item.assert_not_called()


# ---- ALY-146: update (AC-03) ----


async def test_update_sends_only_schedule_and_spec(make_context):
    api = _todo_api()
    ctx = make_context(api)
    await ProductivityTool(ctx).execute(
        {
            "action": "todo_update",
            "id": "11111111-1111-1111-1111-111111111111",
            "scheduled_for": "2026-10-20",
            "spec_key": "ALY-146",
        },
        ctx,
    )
    assert api.update_todo_item.call_args[0][1] == {
        "scheduledFor": "2026-10-20",
        "specKey": "ALY-146",
    }


async def test_update_clear_sends_nulls(make_context):
    api = _todo_api()
    ctx = make_context(api)
    await ProductivityTool(ctx).execute(
        {
            "action": "todo_update",
            "id": "11111111-1111-1111-1111-111111111111",
            "clear": ["scheduled_for", "spec"],
        },
        ctx,
    )
    assert api.update_todo_item.call_args[0][1] == {
        "scheduledFor": None,
        "specKey": None,
    }


# ---- ALY-146: list (AC-04, AC-05, BR-08, D-06) ----

_ID = "11111111-1111-1111-1111-111111111111"


async def test_list_without_bucket_status_spec_is_unchanged(make_context):
    api = _todo_api()
    api.list_todo_items.side_effect = [
        [{"id": "a", "title": "P"}],
        [{"id": "b", "title": "I"}],
    ]
    ctx = make_context(api)
    result = await ProductivityTool(ctx).execute({"action": "todo_list"}, ctx)
    statuses = [c.kwargs["status"] for c in api.list_todo_items.call_args_list]
    assert statuses == ["pending", "in_progress"]
    assert all("spec" not in c.kwargs for c in api.list_todo_items.call_args_list)
    api.list_todo_view.assert_not_called()
    assert "TODOs (2)" in result["content"][0]["text"]


async def test_list_bucket_uses_view_with_today_and_prints_next_page(make_context):
    api = _todo_api()
    api.list_todo_view.return_value = {
        "items": [{"id": "a", "title": "Plan"}],
        "next_cursor": "CUR1",
    }
    ctx = make_context(api)
    result = await ProductivityTool(ctx).execute(
        {
            "action": "todo_list",
            "bucket": "today",
            "timezone": "Pacific/Kiritimati",
            "cursor": "CUR0",
            "query": "pl",
            "priority": "high",
            "category": "work",
            "spec_key": "ALY-146",
            "limit": 5,
        },
        ctx,
    )
    args, kwargs = api.list_todo_view.call_args
    assert args == ("today",)
    assert kwargs["cursor"] == "CUR0"
    assert kwargs["q"] == "pl"
    assert kwargs["priority"] == "high"
    assert kwargs["category"] == "work"
    assert kwargs["spec"] == "ALY-146"
    assert kwargs["limit"] == 5
    assert len(kwargs["today"]) == 10
    api.list_todo_items.assert_not_called()
    out = result["content"][0]["text"]
    assert "cursor=CUR1" in out and "timezone=Pacific/Kiritimati" in out
    assert "bucket=today" in out


async def test_list_bucket_and_status_is_input_error(make_context):
    api = _todo_api()
    ctx = make_context(api)
    result = await ProductivityTool(ctx).execute(
        {"action": "todo_list", "bucket": "today", "status": "pending"}, ctx
    )
    assert result["isError"] is True
    assert result["content"][0]["text"] == "Use bucket or status, not both."
    api.list_todo_view.assert_not_called()
    api.list_todo_items.assert_not_called()


async def test_list_unknown_timezone_is_input_error(make_context):
    api = _todo_api()
    ctx = make_context(api)
    result = await ProductivityTool(ctx).execute(
        {"action": "todo_list", "bucket": "today", "timezone": "Mars/Base"}, ctx
    )
    assert result["isError"] is True
    assert result["content"][0]["text"].startswith("Unknown timezone 'Mars/Base'")
    api.list_todo_view.assert_not_called()


async def test_list_spec_key_alone_lists_open_todos_of_the_spec(make_context):
    api = _todo_api()
    api.list_todo_items.return_value = [{"id": "a", "title": "S"}]
    ctx = make_context(api)
    result = await ProductivityTool(ctx).execute(
        {"action": "todo_list", "spec_key": "ALY-146"}, ctx
    )
    assert api.list_todo_items.call_count == 1
    kwargs = api.list_todo_items.call_args.kwargs
    assert kwargs["spec"] == "ALY-146"
    assert "status" not in kwargs
    assert "TODOs (1)" in result["content"][0]["text"]


async def test_list_unreadable_spec_prints_the_api_not_found_text(make_context):
    api = _todo_api()
    api.list_todo_items.side_effect = AllyeApiError(
        "Spec ALY-999 not found", status_code=404, code="NOT_FOUND"
    )
    ctx = make_context(api)
    result = await ProductivityTool(ctx).execute(
        {"action": "todo_list", "spec_key": "ALY-999"}, ctx
    )
    assert result["isError"] is True
    assert "not found" in result["content"][0]["text"]


async def test_todo_fake_api_still_serves_legacy_flow(
    make_context, fake_productivity_api
):
    ctx = make_context(fake_productivity_api)
    tool = ProductivityTool(ctx)
    await tool.execute({"action": "todo_create", "title": "Q", "content": "c"}, ctx)
    listed = await tool.execute({"action": "todo_list", "status": "pending"}, ctx)
    assert "Q" in listed["content"][0]["text"]


# ---- ALY-146.4: buckets, move and checklist actions (AC-06..08, BR-04, D-05) ----

_UTC_CLOCK_TODAY = "2026-10-18"


async def _run(tool, ctx, **args):
    return (await tool.execute(args, ctx))["content"][0]["text"]


async def _create(tool, ctx, title, **extra):
    out = await _run(tool, ctx, action="todo_create", title=title, content="c", **extra)
    return out.split("ID: ")[1].split("\n")[0]


async def test_buckets_prints_counts_with_one_request_and_no_team(make_context):
    api = _todo_api()
    api.get_todo_buckets.return_value = {
        "today": {"total": 5, "now": 2, "overdue": 1, "later": 2, "closed_today": 3},
        "upcoming": 4,
        "someday": 7,
        "logbook": 9,
    }
    ctx = make_context(api)
    out = await _run(ProductivityTool(ctx), ctx, action="todo_buckets")
    assert "Today: 5 (now 2, overdue 1, later 2, closed today 3)" in out
    assert "Upcoming: 4" in out and "Someday: 7" in out and "Logbook: 9" in out
    assert api.get_todo_buckets.call_count == 1
    kwargs = api.get_todo_buckets.call_args.kwargs
    assert kwargs["utc_offset"] == 0 and "team_id" not in kwargs


async def test_buckets_unknown_timezone_is_an_input_error_without_request(
    make_context,
):
    api = _todo_api()
    ctx = make_context(api)
    result = await ProductivityTool(ctx).execute(
        {"action": "todo_buckets", "timezone": "Mars/Base"}, ctx
    )
    assert result["isError"] is True
    assert "Unknown timezone 'Mars/Base'" in result["content"][0]["text"]
    api.get_todo_buckets.assert_not_called()


async def test_buckets_through_the_fake_counts_the_owner_todos_only(
    make_context, fake_productivity_api
):
    ctx = make_context(fake_productivity_api)
    tool = ProductivityTool(ctx)
    await _create(tool, ctx, "a", scheduled_for="2026-10-01")
    await _create(tool, ctx, "b")
    other = fake_productivity_api.as_user("user-2")
    other_ctx = make_context(other)
    await _create(ProductivityTool(other_ctx), other_ctx, "c")
    out = await _run(tool, ctx, action="todo_buckets")
    assert "Today: 1 (now 0, overdue 1" in out and "Someday: 1" in out
    other_out = await _run(
        ProductivityTool(other_ctx), other_ctx, action="todo_buckets"
    )
    assert "Someday: 1" in other_out and "Today: 0" in other_out


async def test_list_bucket_pages_with_cursor_through_the_fake(
    make_context, fake_productivity_api
):
    ctx = make_context(fake_productivity_api)
    tool = ProductivityTool(ctx)
    for name in ("one", "two", "three"):
        await _create(tool, ctx, name)
    first = await _run(
        tool, ctx, action="todo_list", bucket="someday", limit=2, timezone="UTC"
    )
    assert "one" in first and "two" in first and "three" not in first
    assert "cursor=c2" in first
    second = await _run(
        tool, ctx, action="todo_list", bucket="someday", limit=2, cursor="c2"
    )
    assert "three" in second and "cursor=" not in second


async def test_list_bucket_with_several_tags_is_an_input_error(make_context):
    api = _todo_api()
    ctx = make_context(api)
    result = await ProductivityTool(ctx).execute(
        {"action": "todo_list", "bucket": "today", "tags": ["a", "b"]}, ctx
    )
    assert result["isError"] is True
    assert "one tag" in result["content"][0]["text"]
    api.list_todo_view.assert_not_called()


async def test_move_after_maps_request_and_prints_new_place(
    make_context, fake_productivity_api
):
    ctx = make_context(fake_productivity_api)
    tool = ProductivityTool(ctx)
    a = await _create(tool, ctx, "first")
    b = await _create(tool, ctx, "second")
    c = await _create(tool, ctx, "third")
    fake_productivity_api.calls.clear()
    out = await _run(tool, ctx, action="todo_move", id=a, after_id=b)
    assert fake_productivity_api.calls == ["move_todo_item"]
    assert "TODO moved" in out and "first" in out
    assert "Position: 131072" in out
    assert list(fake_productivity_api.items) == [b, a, c]
    again = await _run(tool, ctx, action="todo_move", id=c, before_id=b)
    assert "Position: 65536" in again


async def test_move_sends_before_and_after_ids_only_in_the_body_args(make_context):
    api = _todo_api()
    api.move_todo_item.return_value = {
        "todo": {"id": _ID1, "title": "T", "position": 7},
        "renumbered": True,
    }
    ctx = make_context(api)
    out = await _run(
        ProductivityTool(ctx),
        ctx,
        action="todo_move",
        id=_ID1,
        before_id=_ID2,
        after_id="33333333-3333-3333-3333-333333333333",
    )
    api.move_todo_item.assert_called_once_with(
        _ID1, before_id=_ID2, after_id="33333333-3333-3333-3333-333333333333"
    )
    assert "renumbered" in out and "Position: 7" in out


async def test_move_requires_id_and_a_neighbour_without_request(make_context):
    api = _todo_api()
    ctx = make_context(api)
    tool = ProductivityTool(ctx)
    no_id = await tool.execute({"action": "todo_move", "after_id": _ID2}, ctx)
    assert "Provide the ID" in no_id["content"][0]["text"]
    neither = await tool.execute({"action": "todo_move", "id": _ID1}, ctx)
    assert neither["isError"] is True
    assert neither["content"][0]["text"] == "Provide before_id or after_id."
    api.move_todo_item.assert_not_called()


async def test_move_of_a_closed_todo_prints_the_reopen_text(
    make_context, fake_productivity_api
):
    ctx = make_context(fake_productivity_api)
    tool = ProductivityTool(ctx)
    a = await _create(tool, ctx, "done one", status="completed")
    b = await _create(tool, ctx, "open one")
    result = await tool.execute({"action": "todo_move", "id": a, "after_id": b}, ctx)
    assert result["isError"] is True
    assert result["content"][0]["text"] == "Reopen the todo before moving it."


async def test_move_foreign_and_unknown_ids_answer_the_same_not_found(
    make_context, fake_productivity_api
):
    mine = fake_productivity_api
    theirs = mine.as_user("user-2")
    my_ctx, their_ctx = make_context(mine), make_context(theirs)
    my_tool, their_tool = ProductivityTool(my_ctx), ProductivityTool(their_ctx)
    mine_id = await _create(my_tool, my_ctx, "mine")
    mine_other = await _create(my_tool, my_ctx, "mine 2")
    foreign_id = await _create(their_tool, their_ctx, "theirs")
    unknown = "99999999-9999-4999-8999-999999999999"

    async def attempt(**args):
        result = await my_tool.execute({"action": "todo_move", **args}, my_ctx)
        assert result["isError"] is True
        return result["content"][0]["text"]

    # the todo itself
    assert await attempt(id=foreign_id, after_id=mine_id) == await attempt(
        id=unknown, after_id=mine_id
    )
    # a neighbour: same text for a foreign and an unknown neighbour
    foreign_nb = await attempt(id=mine_id, before_id=foreign_id)
    unknown_nb = await attempt(id=mine_id, before_id=unknown)
    assert foreign_nb == unknown_nb == _NOT_FOUND_TEXT
    assert mine_other in mine.items


async def test_checklist_add_maps_request_and_shows_item(
    make_context, fake_productivity_api
):
    ctx = make_context(fake_productivity_api)
    tool = ProductivityTool(ctx)
    todo = await _create(tool, ctx, "T")
    fake_productivity_api.calls.clear()
    out = await _run(
        tool, ctx, action="todo_checklist_add", id=todo, text="Draft the contract"
    )
    assert fake_productivity_api.calls == ["add_todo_checklist_item", "get_todo_item"]
    assert "Checklist item added" in out and "Draft the contract" in out
    got = await _run(tool, ctx, action="todo_get", id=todo)
    assert "Checklist: 0/1 done" in got
    assert "- [ ] Draft the contract (id: " in got


async def test_checklist_update_toggles_and_edits(make_context, fake_productivity_api):
    ctx = make_context(fake_productivity_api)
    tool = ProductivityTool(ctx)
    todo = await _create(tool, ctx, "T")
    await _run(tool, ctx, action="todo_checklist_add", id=todo, text="a")
    item = fake_productivity_api.items[todo]["checklist"][0]["id"]
    fake_productivity_api.calls.clear()
    out = await _run(
        tool, ctx, action="todo_checklist_update", id=todo, item_id=item, done=True
    )
    assert fake_productivity_api.calls == [
        "update_todo_checklist_item",
        "get_todo_item",
    ]
    assert "Checklist item updated" in out and "[x] a" in out
    got = await _run(tool, ctx, action="todo_get", id=todo)
    assert "Checklist: 1/1 done" in got
    await _run(
        tool, ctx, action="todo_checklist_update", id=todo, item_id=item, text="b"
    )
    item_state = fake_productivity_api.items[todo]["checklist"][0]
    assert item_state["text"] == "b" and item_state["done"] is True
    await _run(
        tool, ctx, action="todo_checklist_update", id=todo, item_id=item, done=False
    )
    assert fake_productivity_api.items[todo]["checklist"][0]["done"] is False


async def test_checklist_update_false_done_is_sent_not_dropped(make_context):
    api = _todo_api()
    ctx = make_context(api)
    await _run(
        ProductivityTool(ctx),
        ctx,
        action="todo_checklist_update",
        id=_ID1,
        item_id=_ID2,
        done=False,
    )
    api.update_todo_checklist_item.assert_called_once_with(
        _ID1, _ID2, text=None, done=False
    )


async def test_checklist_remove_and_progress_from_api_counts(
    make_context, fake_productivity_api
):
    ctx = make_context(fake_productivity_api)
    tool = ProductivityTool(ctx)
    todo = await _create(tool, ctx, "T")
    await _run(tool, ctx, action="todo_checklist_add", id=todo, text="a")
    item = fake_productivity_api.items[todo]["checklist"][0]["id"]
    fake_productivity_api.calls.clear()
    out = await _run(tool, ctx, action="todo_checklist_remove", id=todo, item_id=item)
    assert fake_productivity_api.calls == [
        "remove_todo_checklist_item",
        "get_todo_item",
    ]
    assert "removed" in out
    assert fake_productivity_api.items[todo]["checklist"] == []


async def test_checklist_actions_get_the_todo_once_for_n_of_m_done(make_context):
    api = _todo_api()
    api.get_todo_item.return_value = {
        "id": _ID1,
        "checklist_total": 3,
        "checklist_done": 2,
    }
    ctx = make_context(api)
    tool = ProductivityTool(ctx)
    for args in (
        {"action": "todo_checklist_add", "text": "x"},
        {"action": "todo_checklist_update", "item_id": _ID2, "done": True},
        {"action": "todo_checklist_remove", "item_id": _ID2},
    ):
        api.get_todo_item.reset_mock()
        out = await _run(tool, ctx, id=_ID1, **args)
        assert "Checklist: 2/3 done" in out
        api.get_todo_item.assert_called_once_with(_ID1, team_id=None)


async def test_checklist_progress_get_failure_keeps_the_write_result(make_context):
    api = _todo_api()
    api.get_todo_item.side_effect = AllyeApiError(
        "HTTP 500 calling /secret", status_code=500
    )
    ctx = make_context(api)
    out = await _run(
        ProductivityTool(ctx), ctx, action="todo_checklist_add", id=_ID1, text="x"
    )
    assert "Checklist item added" in out
    assert "Checklist counts could not be fetched." in out
    assert "secret" not in out and "500" not in out
    assert api.add_todo_checklist_item.call_count == 1


async def test_checklist_get_failure_on_remove_does_not_fail_or_retry(make_context):
    api = _todo_api()
    api.get_todo_item.side_effect = RuntimeError("boom")
    ctx = make_context(api)
    result = await ProductivityTool(ctx).execute(
        {"action": "todo_checklist_remove", "id": _ID1, "item_id": _ID2}, ctx
    )
    assert not result.get("isError")
    assert "removed" in result["content"][0]["text"]
    assert "could not be fetched" in result["content"][0]["text"]
    assert api.remove_todo_checklist_item.call_count == 1


async def test_checklist_write_error_is_mapped_without_a_get(
    make_context, fake_productivity_api
):
    ctx = make_context(fake_productivity_api)
    tool = ProductivityTool(ctx)
    todo = await _create(tool, ctx, "T")
    fake_productivity_api.calls.clear()
    result = await tool.execute(
        {"action": "todo_checklist_remove", "id": todo, "item_id": _ID2}, ctx
    )
    assert result["isError"] is True
    assert fake_productivity_api.calls == ["remove_todo_checklist_item"]


async def test_checklist_actions_make_exactly_two_requests_on_the_fake(
    make_context, fake_productivity_api
):
    ctx = make_context(fake_productivity_api)
    tool = ProductivityTool(ctx)
    todo = await _create(tool, ctx, "T")
    fake_productivity_api.calls.clear()
    await _run(tool, ctx, action="todo_checklist_add", id=todo, text="a")
    assert fake_productivity_api.calls == ["add_todo_checklist_item", "get_todo_item"]
    item = fake_productivity_api.items[todo]["checklist"][0]["id"]
    fake_productivity_api.calls.clear()
    out = await _run(
        tool, ctx, action="todo_checklist_update", id=todo, item_id=item, done=True
    )
    assert fake_productivity_api.calls == [
        "update_todo_checklist_item",
        "get_todo_item",
    ]
    assert "Checklist: 1/1 done" in out
    fake_productivity_api.calls.clear()
    out = await _run(tool, ctx, action="todo_checklist_remove", id=todo, item_id=item)
    assert fake_productivity_api.calls == [
        "remove_todo_checklist_item",
        "get_todo_item",
    ]
    assert "Checklist: 0/0 done" in out


_REQUESTS_PER_ACTION = {
    "todo_list": 2,  # unchanged merged pending + in_progress listing
    "todo_checklist_add": 2,
    "todo_checklist_update": 2,
    "todo_checklist_remove": 2,
}


@pytest.mark.parametrize("action", sorted(_ALL_ARGS))
async def test_requests_per_action_nfr01(make_context, action):
    api = _todo_api()
    ctx = make_context(api)
    await ProductivityTool(ctx).execute({"action": action, **_ALL_ARGS[action]}, ctx)
    requests = [c for c in api.method_calls if c[0] != "get_default_team"]
    assert len(requests) == _REQUESTS_PER_ACTION.get(action, 1), requests


async def test_create_with_checklist_makes_one_plus_n_requests(make_context):
    api = _todo_api()
    api.add_todo_checklist_item.return_value = {"id": "i", "text": "a"}
    ctx = make_context(api)
    await ProductivityTool(ctx).execute(
        {
            "action": "todo_create",
            "title": "T",
            "content": "C",
            "checklist": ["a", "b"],
        },
        ctx,
    )
    assert len([c for c in api.method_calls if c[0] != "get_default_team"]) == 3


@pytest.mark.parametrize(
    "args,message",
    [
        ({"action": "todo_checklist_add", "text": "x"}, "Provide the ID and text"),
        ({"action": "todo_checklist_add", "id": _ID1}, "Provide the ID and text"),
        (
            {"action": "todo_checklist_update", "item_id": _ID2, "done": True},
            "Provide the ID and item_id",
        ),
        (
            {"action": "todo_checklist_update", "id": _ID1, "done": True},
            "Provide the ID and item_id",
        ),
        (
            {"action": "todo_checklist_update", "id": _ID1, "item_id": _ID2},
            "Provide text and/or done.",
        ),
        ({"action": "todo_checklist_remove", "id": _ID1}, "Provide the ID and item_id"),
        (
            {"action": "todo_checklist_remove", "item_id": _ID2},
            "Provide the ID and item_id",
        ),
    ],
)
async def test_checklist_missing_parameters_are_input_errors_without_request(
    make_context, args, message
):
    api = _todo_api()
    ctx = make_context(api)
    result = await ProductivityTool(ctx).execute(args, ctx)
    assert message in result["content"][0]["text"]
    assert api.mock_calls == [] or all(
        c[0] == "get_default_team" for c in api.mock_calls
    )


async def test_checklist_foreign_todo_and_item_answer_like_unknown(
    make_context, fake_productivity_api
):
    mine = fake_productivity_api
    theirs = mine.as_user("user-2")
    my_ctx, their_ctx = make_context(mine), make_context(theirs)
    my_tool, their_tool = ProductivityTool(my_ctx), ProductivityTool(their_ctx)
    mine_todo = await _create(my_tool, my_ctx, "mine")
    foreign_todo = await _create(their_tool, their_ctx, "theirs")
    await _run(
        their_tool, their_ctx, action="todo_checklist_add", id=foreign_todo, text="s"
    )
    foreign_item = theirs.items[foreign_todo]["checklist"][0]["id"]
    unknown = "99999999-9999-4999-8999-999999999999"

    async def attempt(action, **args):
        result = await my_tool.execute({"action": action, **args}, my_ctx)
        assert result["isError"] is True
        return result["content"][0]["text"]

    # foreign todo == unknown todo, for add/update/remove
    for action, extra in (
        ("todo_checklist_add", {"text": "x"}),
        ("todo_checklist_update", {"item_id": _ID2, "done": True}),
        ("todo_checklist_remove", {"item_id": _ID2}),
    ):
        assert await attempt(action, id=foreign_todo, **extra) == await attempt(
            action, id=unknown, **extra
        )
    # my todo + foreign item == my todo + unknown item
    for action, extra in (
        ("todo_checklist_update", {"done": True}),
        ("todo_checklist_remove", {}),
    ):
        got = await attempt(action, id=mine_todo, item_id=foreign_item, **extra)
        want = await attempt(action, id=mine_todo, item_id=unknown, **extra)
        assert got == want == _ITEM_NOT_FOUND_TEXT
    assert theirs.items[foreign_todo]["checklist"][0]["done"] is False


async def test_checklist_item_move_is_not_exposed():
    assert "item_move" not in ProductivityRequest.model_json_schema()["properties"]
    from allye_mcp.application.tools import productivity as module

    assert not [a for a in module._todo_action_choices() if "checklist_move" in a]


@pytest.mark.parametrize(
    "action",
    [
        "todo_buckets",
        "todo_move",
        "todo_checklist_add",
        "todo_checklist_update",
        "todo_checklist_remove",
    ],
)
async def test_new_actions_are_listed_in_help(make_context, action):
    ctx = make_context(_todo_api())
    out = await _run(ProductivityTool(ctx), ctx, action="todo_help")
    assert f"`{action}`" in out


def _wire_error(status, code, message="server words", path="/todo-items/SECRET"):
    return AllyeApiError(
        f"HTTP {status} calling /api{path}: {message}",
        status_code=status,
        code=code,
        api_message=message,
    )


_FORBIDDEN_IN_ERRORS = ("HTTP", "/api", "todo-items", "SECRET", "server words")

# (api status, api code, action args, expected text)
_ERROR_CASES = [
    (404, "TODO_NOT_FOUND", {"action": "todo_get", "id": _ID1}, _NOT_FOUND_TEXT),
    (
        404,
        "TODO_NOT_FOUND",
        {"action": "todo_update", "id": _ID1, "title": "t"},
        _NOT_FOUND_TEXT,
    ),
    (404, "TODO_NOT_FOUND", {"action": "todo_delete", "id": _ID1}, _NOT_FOUND_TEXT),
    (
        404,
        "TODO_NOT_FOUND",
        {"action": "todo_move", "id": _ID1, "after_id": _ID2},
        _NOT_FOUND_TEXT,
    ),
    (
        404,
        "TODO_NOT_FOUND",
        {"action": "todo_checklist_add", "id": _ID1, "text": "x"},
        _NOT_FOUND_TEXT,
    ),
    (
        404,
        "CHECKLIST_ITEM_NOT_FOUND",
        {"action": "todo_checklist_remove", "id": _ID1, "item_id": _ID2},
        _ITEM_NOT_FOUND_TEXT,
    ),
    (
        409,
        "TODO_CLOSED",
        {"action": "todo_move", "id": _ID1, "after_id": _ID2},
        "Reopen the todo before moving it.",
    ),
    (
        404,
        "SPEC_NOT_FOUND_OR_UNREADABLE",
        {"action": "todo_list", "spec_key": "ALY-999"},
        "No spec 'ALY-999' was found or you cannot read it. Check the key or drop spec_key.",
    ),
    (
        409,
        "CHECKLIST_LIMIT_REACHED",
        {"action": "todo_checklist_add", "id": _ID1, "text": "x"},
        "The checklist is full (50 items per todo, 20000 per user). Remove an item first.",
    ),
    (
        409,
        "TODO_LIMIT_REACHED",
        {"action": "todo_create", "title": "t", "content": "c"},
        "You reached the limit of 10000 todos. Delete completed todos first.",
    ),
    (
        400,
        "TODO_DATE_IN_PAST",
        {"action": "todo_update", "id": _ID1, "title": "t"},
        "That date is in the past. Pick today or a later date.",
    ),
    (
        400,
        "INVALID_CURSOR",
        {"action": "todo_list", "bucket": "someday", "cursor": "zzz"},
        "The cursor is not valid: request the first page again without a cursor.",
    ),
    (
        400,
        "TODO_DATE_CONFLICT",
        {"action": "todo_update", "id": _ID1, "title": "t"},
        "scheduled_for and due_date name different days. Send one of them or the same day.",
    ),
    (
        429,
        None,
        {"action": "todo_get", "id": _ID1},
        "Too many requests. Wait a moment and try again later.",
    ),
    (
        500,
        None,
        {"action": "todo_get", "id": _ID1},
        "The Allye API could not complete the request. Try again later.",
    ),
    (
        418,
        "SOMETHING_NEW",
        {"action": "todo_get", "id": _ID1},
        "The API refused the request.",
    ),
    (
        401,
        None,
        {"action": "todo_get", "id": _ID1},
        "Not authorised; reconnect the Allye MCP.",
    ),
    (
        403,
        "MISSING_PERMISSION",
        {"action": "todo_get", "id": _ID1},
        "You are not allowed to do that.",
    ),
    (
        403,
        "FORBIDDEN_TEAM",
        {"action": "todo_list", "spec_key": "ALY-1"},
        "You are not allowed to read that spec.",
    ),
    (
        422,
        "WHATEVER",
        {"action": "todo_list", "spec_key": "ALY-1"},
        "The API refused the request.",
    ),
]


@pytest.mark.parametrize("status,code,args,expected", _ERROR_CASES)
async def test_todo_api_errors_map_to_actionable_text(
    make_context, status, code, args, expected
):
    api = _todo_api()
    err = _wire_error(status, code)
    for name in (
        "get_todo_item",
        "update_todo_item",
        "delete_todo_item",
        "create_todo_item",
        "list_todo_items",
        "list_todo_view",
        "move_todo_item",
        "add_todo_checklist_item",
        "remove_todo_checklist_item",
    ):
        getattr(api, name).side_effect = err
    ctx = make_context(api)
    result = await ProductivityTool(ctx).execute(args, ctx)
    assert result["isError"] is True
    out = result["content"][0]["text"]
    assert out == expected
    for bad in _FORBIDDEN_IN_ERRORS:
        assert bad not in out


async def test_todo_validation_uuid_message_is_actionable(make_context):
    api = _todo_api()
    api.get_todo_item.side_effect = _wire_error(
        400, "VALIDATION_FAILED", "id must be a UUID"
    )
    ctx = make_context(api)
    out = await _run(ProductivityTool(ctx), ctx, action="todo_get", id=_ID1)
    assert out == "That id is not a valid todo id (UUID)."


async def test_todo_other_validation_failure_never_echoes_the_body(make_context):
    api = _todo_api()
    api.get_todo_item.side_effect = AllyeApiError(
        "HTTP 400 calling /api/todo-items/SECRET: bad",
        status_code=400,
        code="VALIDATION_FAILED",
        api_message="title 'my private title' is invalid",
        details={"field": "title"},
    )
    ctx = make_context(api)
    out = await _run(ProductivityTool(ctx), ctx, action="todo_get", id=_ID1)
    assert out == "The API rejected the request: title"
    api.get_todo_item.side_effect = _wire_error(400, "VALIDATION_FAILED", "x y")
    out = await _run(ProductivityTool(ctx), ctx, action="todo_get", id=_ID1)
    assert out == "The API rejected the request. Check the parameters and try again."


async def test_todo_mutations_are_not_retried_on_error(make_context):
    api = _todo_api()
    api.add_todo_checklist_item.side_effect = _wire_error(429, None)
    ctx = make_context(api)
    await _run(
        ProductivityTool(ctx), ctx, action="todo_checklist_add", id=_ID1, text="x"
    )
    assert api.add_todo_checklist_item.call_count == 1


async def test_unreadable_and_unknown_spec_key_print_identical_text(make_context):
    api = _todo_api()
    ctx = make_context(api)
    api.list_todo_items.side_effect = _wire_error(
        404, "SPEC_NOT_FOUND_OR_UNREADABLE", "Spec not found"
    )
    a = await _run(ProductivityTool(ctx), ctx, action="todo_list", spec_key="ALY-1")
    api.list_todo_items.side_effect = _wire_error(
        404, "SPEC_NOT_FOUND_OR_UNREADABLE", "Spec not found or unreadable"
    )
    b = await _run(ProductivityTool(ctx), ctx, action="todo_list", spec_key="ALY-1")
    assert a == b


@pytest.mark.parametrize("code", ["MISSING_PERMISSION", "FORBIDDEN_TEAM"])
async def test_forbidden_never_echoes_permissions_or_teams(make_context, code):
    api = _todo_api()
    api.list_todo_items.side_effect = AllyeApiError(
        "HTTP 403 calling /api/todo-items",
        status_code=403,
        code=code,
        api_message="Missing permission projects:select in team Secret Team",
        details={"permission": "projects:select", "teams": ["Secret Team"]},
    )
    ctx = make_context(api)
    out = await _run(ProductivityTool(ctx), ctx, action="todo_list", spec_key="ALY-1")
    assert out == "You are not allowed to read that spec."
    for bad in ("projects:select", "Secret", "team", "Next:", code):
        assert bad not in out


# ---- ALY-146: schema and help text (AC-11, NFR-02) ----

# len(json.dumps(ProductivityRequest.model_json_schema())) measured at
# origin/develop (4a5ee36), before the ALY-146 parameters were added.
_SCHEMA_BASELINE_BYTES = 4167
_SCHEMA_MAX_GROWTH_BYTES = 3072

_BR03_BR04_PARAMS = [
    "scheduled_for",
    "spec_key",
    "clear",
    "bucket",
    "timezone",
    "cursor",
    "before_id",
    "after_id",
    "item_id",
    "text",
    "done",
    "checklist",
    "team_id",
    "due_date",
]
_BR04_ACTIONS = [
    "todo_buckets",
    "todo_move",
    "todo_checklist_add",
    "todo_checklist_update",
    "todo_checklist_remove",
]


def test_schema_growth_stays_under_3kb():
    import json

    size = len(json.dumps(ProductivityRequest.model_json_schema()))
    assert size - _SCHEMA_BASELINE_BYTES < _SCHEMA_MAX_GROWTH_BYTES, size


def test_schema_lists_every_new_param_and_action():
    schema = ProductivityRequest.model_json_schema()
    for name in _BR03_BR04_PARAMS:
        assert name in schema["properties"], name
    assert set(_BR04_ACTIONS) <= set(schema["properties"]["action"]["enum"])


def test_schema_states_personal_and_team_id_deprecated():
    schema = ProductivityRequest.model_json_schema()
    assert "personal, never shared" in schema["properties"]["action"]["description"]
    team = schema["properties"]["team_id"]["description"].lower()
    assert "deprecated" in team and "ignored" in team


async def test_help_documents_every_param_action_and_rules(make_context):
    ctx = make_context(_todo_api())
    out = await _run(ProductivityTool(ctx), ctx, action="todo_help")
    for name in _BR03_BR04_PARAMS + _BR04_ACTIONS:
        assert f"`{name}`" in out, name
    for phrase in (
        "personal, never shared",
        "deprecated",
        "ignored",
        "legacy",
        "IANA",
        "minutes east",
        "cursor",
        "second read-only request",
    ):
        assert phrase in out, phrase
