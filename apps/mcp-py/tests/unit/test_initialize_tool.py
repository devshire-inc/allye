from __future__ import annotations

import json

from unittest.mock import MagicMock

import pytest
from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.application.tools.initialize import InitializeRequest, InitializeTool
from allye_mcp.application.tools.team import DEFAULT_TEAM_RULE
from allye_mcp.domain.user_config import DEPRECATION_WARNING


async def test_initialize_does_not_hide_late_authorization_outage(
    make_context, fake_initialize_api
):
    error = McpHttpError(503, "MCP_AUTH_UNAVAILABLE", "Dependency unavailable")

    def unavailable(**kwargs):
        raise error

    fake_initialize_api.list_tasks = unavailable
    context = make_context(fake_initialize_api)
    with pytest.raises(McpHttpError) as caught:
        await InitializeTool(context).execute({"action": "init"}, context)
    assert caught.value is error


async def test_initialize_persists_teams_into_context(
    make_context, fake_initialize_api
):
    """init must store the user's teams so team_list/team_switch see them."""
    teams = [
        {"id": "team-1", "name": "Development", "prefix": "TEMA", "role": "member"},
        {"id": "team-2", "name": "ShopApp", "prefix": "SHOP", "role": "member"},
    ]
    fake_initialize_api.get_profile = lambda: {
        "user": {"id": "user-1", "name": "Usuário", "language": "pt-BR"},
        "tenant": {"name": "Allye"},
        "teams": teams,
    }
    context = make_context(fake_initialize_api)
    tool = InitializeTool(context)
    req = InitializeRequest(action="init")
    await tool.execute(req.model_dump(), context)
    assert context.user_teams == teams


async def test_initialize_lists_open_tasks_and_specs_in_review(
    make_context, fake_initialize_api
):
    calls: dict = {}

    def list_tasks(**params):
        calls["tasks"] = params
        return {
            "data": [{"key": "ALY-7.1", "title": "Do it", "spec": {"key": "ALY-7"}}]
        }

    def list_specs(**params):
        calls["specs"] = params
        return {"data": [{"key": "ALY-8", "title": "Review me", "status": "in_review"}]}

    fake_initialize_api.list_tasks = list_tasks
    fake_initialize_api.list_specs = list_specs
    context = make_context(fake_initialize_api)
    result = await InitializeTool(context).execute({"action": "init"}, context)
    body = str(result)

    assert calls["tasks"]["mine"] is True
    assert calls["tasks"]["include_done"] is False
    assert calls["specs"] == {"owner_id": "user-1", "status": "in_review", "limit": 10}
    assert "my_open_tasks" in body and "ALY-7.1" in body
    assert "my_specs_in_review" in body and "ALY-8" in body
    assert "work_items" not in body


# ── ALY-16.5: team context from the API default team ([AC-11], [AC-17]) ──

TEAMS = [
    {"id": "team-1", "name": "Development", "prefix": "TEMA", "role": "member"},
    {"id": "team-2", "name": "ShopApp", "prefix": "SHOP", "role": "admin"},
]


def _profile_with(teams):
    # The raw API profile: ``team`` is the first membership, never null.
    return {
        "user": {"id": "user-1", "name": "Usuário"},
        "tenant": {"id": "tenant-1", "name": "Allye"},
        "team": dict(teams[0]),
        "teams": [dict(t) for t in teams],
    }


async def _init_text(make_context, api, teams, default):
    calls = []

    def get_default_team():
        calls.append("get_default_team")
        return dict(default) if default else None

    api.get_profile = lambda: _profile_with(teams)
    api.get_default_team = get_default_team
    context = make_context(api)
    result = await InitializeTool(context).execute(
        {"action": "init", "include_user_docs": True}, context
    )
    return result["content"][0]["text"], calls


def _json_payload(body: str) -> dict:
    block = body.split("```json", 1)[1].split("```", 1)[0]
    return json.loads(block)


async def test_initialize_shows_the_api_default_team_and_rule(
    make_context, fake_initialize_api
):
    body, calls = await _init_text(make_context, fake_initialize_api, TEAMS, TEAMS[1])

    assert calls == ["get_default_team"]  # NFR-01: one default read per call
    assert "**Default team**: ShopApp [SHOP] (`team-2`)" in body
    assert DEFAULT_TEAM_RULE in body
    assert "team_set_default" in body
    assert "`team-1`" in body and "`team-2`" in body
    assert "pass `team_id` explicitly on memory writes" in body
    for banned in ("Active Team", "active_team", "team_switch", "ACTION REQUIRED"):
        assert banned not in body


async def test_initialize_shows_none_without_a_default_team(
    make_context, fake_initialize_api
):
    body, _ = await _init_text(make_context, fake_initialize_api, TEAMS, None)

    assert "**Default team**: none" in body
    assert DEFAULT_TEAM_RULE in body
    assert "pass `team_id` explicitly on memory writes" in body
    for banned in ("Active Team", "team_switch", "ACTION REQUIRED", "Not set"):
        assert banned not in body


async def test_single_team_user_gets_no_memory_team_id_recommendation(
    make_context, fake_initialize_api
):
    body, _ = await _init_text(make_context, fake_initialize_api, TEAMS[:1], None)

    assert "**Default team**: none" in body
    assert DEFAULT_TEAM_RULE in body
    assert "pass `team_id` explicitly on memory writes" not in body


async def test_profile_team_is_the_api_default_and_teams_are_compact(
    make_context, fake_initialize_api
):
    body, _ = await _init_text(make_context, fake_initialize_api, TEAMS, TEAMS[1])
    profile = _json_payload(body)["profile"]

    assert profile["team"] == {"id": "team-2", "name": "ShopApp", "prefix": "SHOP"}
    assert profile["teams"] == [
        {"id": "team-1", "name": "Development", "prefix": "TEMA"},
        {"id": "team-2", "name": "ShopApp", "prefix": "SHOP"},
    ]


async def test_profile_team_is_null_without_a_default_team(
    make_context, fake_initialize_api
):
    body, _ = await _init_text(make_context, fake_initialize_api, TEAMS, None)

    assert _json_payload(body)["profile"]["team"] is None


async def test_initialize_requests_no_documents_and_ignores_the_flag(
    make_context, fake_initialize_api
):
    """[AC-01]/[AC-04]: no document request, no document text, flag ignored."""
    api = MagicMock(wraps=fake_initialize_api)
    body, _ = await _init_text(make_context, api, TEAMS, None)

    assert not any("document" in call[0] for call in api.method_calls)
    payload = _json_payload(body)
    assert "core_documents" not in payload
    assert "user_documents" not in payload
    assert "**Default team**: none" in body
    assert payload["profile"]["team"] is None


async def test_include_user_docs_true_adds_the_deprecation_warning(
    make_context, fake_initialize_api
):
    body, _ = await _init_text(make_context, fake_initialize_api, TEAMS, None)

    assert DEPRECATION_WARNING in body


async def test_omitted_include_user_docs_adds_no_warning(
    make_context, fake_initialize_api
):
    fake_initialize_api.get_profile = lambda: _profile_with(TEAMS)
    fake_initialize_api.get_default_team = lambda: None
    context = make_context(fake_initialize_api)

    result = await InitializeTool(context).execute({"action": "init"}, context)

    assert DEPRECATION_WARNING not in result["content"][0]["text"]


async def test_instructions_after_the_data_are_short_and_end_with_the_preferences_line(
    make_context, fake_initialize_api
):
    """[AC-01]/[BR-02]: no document text; the closing line is the last line."""
    body, _ = await _init_text(make_context, fake_initialize_api, TEAMS, None)

    instructions = body.rsplit("```", 1)[1]
    assert len(instructions) < 1800
    assert body.splitlines()[-1] == "For your preferences call `memory_preferences`."
    assert body.count("For your preferences call `memory_preferences`.") == 1
    assert "Memory Usage Instructions" not in body


async def test_empty_profile_returns_the_warning_and_no_json_block(
    make_context, fake_initialize_api
):
    fake_initialize_api.get_profile = lambda: {}
    context = make_context(fake_initialize_api)

    result = await InitializeTool(context).execute({"action": "init"}, context)

    body = result["content"][0]["text"]
    assert "Could not load the profile" in body
    assert "```json" not in body


@pytest.mark.parametrize("flag", [False, None])
async def test_include_user_docs_false_or_null_adds_no_warning(
    make_context, fake_initialize_api, flag
):
    fake_initialize_api.get_profile = lambda: _profile_with(TEAMS)
    fake_initialize_api.get_default_team = lambda: None
    context = make_context(fake_initialize_api)

    result = await InitializeTool(context).execute(
        {"action": "init", "include_user_docs": flag}, context
    )

    assert DEPRECATION_WARNING not in result["content"][0]["text"]
