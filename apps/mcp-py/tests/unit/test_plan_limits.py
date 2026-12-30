"""Plan refusals (ALY-344): every create that can meet a limit explains it."""

from __future__ import annotations

import logging

import pytest

from allye_mcp.domain.plan_limits import explain_plan_limit
from allye_mcp.infrastructure.allye_api.client import AllyeApiClient
from allye_mcp.infrastructure.config import Settings
from allye_mcp.infrastructure.context import AppContext
from allye_mcp.interface.mcp_server import build_server
from tests.unit.test_infra_client import _api_server

TEAM = "11111111-1111-4111-8111-111111111111"
SENTENCE = "Your plan allows 100 memories and you have 100."
ADVICE = (
    " Nothing was saved. Do not retry: tell the person that a plan limit was "
    "reached. Existing items can still be read and updated."
)


def _refusal(message):
    body = {
        "code": "PLAN_LIMIT_REACHED",
        "details": {"feature": "a_future_limit", "limit": 100, "current": 100},
    }
    if message:
        body["message"] = message
    return (403, {"error": {"statusCode": 403, "message": body}}, "application/json")


@pytest.mark.parametrize(
    ("tool", "arguments", "path"),
    [
        (
            "intelligence",
            {
                "action": "memory_save",
                "title": "t",
                "content": "c",
                "tags": ["x"],
                "team_id": TEAM,
            },
            "/api/memories/save",
        ),
        (
            "skills",
            {
                "action": "skill_create",
                "name": "n",
                "content": "c",
                "scope": "personal",
            },
            "/api/skills",
        ),
        ("kb", {"action": "kb_create", "space": "ALY", "title": "t"}, "/api/kb/pages"),
        (
            "projects",
            {"action": "project_create", "name": "n", "key": "NEW", "team_id": TEAM},
            "/api/projects",
        ),
    ],
)
async def test_full_plan_is_explained_after_exactly_one_request(tool, arguments, path):
    with _api_server([_refusal(SENTENCE)]) as (base_url, captured):
        context = AppContext(
            settings=Settings(),
            logger=logging.getLogger("test"),
            api_client=AllyeApiClient(base_url, "pat"),
        )
        context.user_teams = [{"id": TEAM, "name": "Solo"}]
        response = await build_server(context).handle(
            {
                "id": 1,
                "method": "tools/call",
                "params": {"name": tool, "arguments": arguments},
            }
        )

    result = response["result"]
    assert result["isError"] is True
    assert result["content"][0]["text"] == (
        f"Error (PLAN_LIMIT_REACHED): {SENTENCE}{ADVICE}"
    )
    assert [item["path"].split("?")[0] for item in captured] == [path]


@pytest.mark.parametrize("sentence", [None, "  "])
def test_refusal_without_a_sentence_gets_a_general_one(sentence):
    assert explain_plan_limit(sentence) == (
        f"Error (PLAN_LIMIT_REACHED): A plan limit was reached.{ADVICE}"
    )
