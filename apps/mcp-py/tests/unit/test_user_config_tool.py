from __future__ import annotations

import json
from unittest.mock import MagicMock

import pytest
from pydantic import ValidationError

from allye_mcp.application.tools.user_config import UserConfigRequest, UserConfigTool
from allye_mcp.domain.user_config import DEPRECATION_WARNING

ACTIONS = ["create", "list", "get", "update", "delete", "help"]


@pytest.mark.parametrize("action", ACTIONS)
async def test_every_action_returns_empty_data_and_the_warning_without_api_call(
    make_context, action
):
    """[AC-03]: stub answer, no API call, no team resolution."""
    api = MagicMock()
    context = make_context(api, default_team="team-test-1")
    api.reset_mock()

    result = await UserConfigTool(context).execute(
        UserConfigRequest(action=action, name="n", content="c").model_dump(), context
    )

    body = result["content"][0]["text"]
    assert DEPRECATION_WARNING in body
    assert json.loads(body.split("```json", 1)[1].split("```", 1)[0]) == {"data": []}
    assert api.mock_calls == []


async def test_old_client_payloads_with_every_legacy_field_still_validate(
    make_context,
):
    api = MagicMock()
    context = make_context(api)

    result = await UserConfigTool(context).execute(
        {
            "action": "update",
            "id": "11111111-1111-1111-1111-111111111111",
            "name": "n",
            "content": "c",
            "mode_id": "22222222-2222-2222-2222-222222222222",
            "is_default": True,
            "metadata": "m",
            "limit": 5,
            "offset": 1,
            "return_content": True,
            "team_id": "33333333-3333-3333-3333-333333333333",
        },
        context,
    )

    assert DEPRECATION_WARNING in result["content"][0]["text"]
    assert api.mock_calls == []


async def test_stub_logs_one_info_line_with_the_tool_name_only(make_context, caplog):
    context = make_context(MagicMock())
    with caplog.at_level("INFO", logger=context.logger.name):
        await UserConfigTool(context).execute(
            {"action": "create", "name": "secret-name", "content": "secret"}, context
        )

    lines = [r.getMessage() for r in caplog.records if "user_config" in r.getMessage()]
    assert lines == ["user_config stub called"]


# ALY-14 BR-07 / AC-08: unknown top-level fields are rejected before any API call


@pytest.mark.parametrize("field,hint", [("teamId", "team_id"), ("bogus", None)])
async def test_unknown_field_is_rejected_without_api_call(make_context, field, hint):
    api = MagicMock()
    context = make_context(api, default_team="team-test-1")
    tool = UserConfigTool(context)

    with pytest.raises(ValueError) as raised:
        await tool.execute({"action": "list", field: "x"}, context)

    message = str(raised.value)
    assert repr(field) in message
    assert "Allowed fields:" in message
    assert "`team_id`" in message
    if hint:
        assert f"did you mean `{hint}`?" in message
    assert api.mock_calls == []


def test_request_model_forbids_extra_fields():
    with pytest.raises(ValidationError):
        UserConfigRequest.model_validate({"action": "list", "teamId": "x"})
