"""``epics`` tool: six actions incl. epic_reopen."""

from __future__ import annotations

import pytest

from allye_mcp.application.tools.epics import EpicsTool
from tests.projects_fixtures import api_error, fixture, load

# Retargeted (ALY-16 BR-01): project-entity calls never pass a team, so the
# client receives ``team_id=None``; ``default_team`` in make_context stands
# for the API default team, which these actions never read.
TEAM = "11111111-1111-1111-1111-111111111111"


@pytest.fixture()
def tool(make_context, mock_api_client):
    instance = EpicsTool(make_context(mock_api_client, default_team=TEAM))
    instance.ctx = make_context(mock_api_client, default_team=TEAM)
    return instance


def _text(result) -> str:
    return result["content"][0]["text"]


def test_six_actions_and_no_status_field_on_update(tool):
    branches = {
        b["properties"]["action"]["const"]: b
        for b in tool.schema()["inputSchema"]["oneOf"]
    }
    assert list(branches) == [
        "epic_list",
        "epic_get",
        "epic_create",
        "epic_update",
        "epic_cancel",
        "epic_reopen",
    ]
    assert "status" not in branches["epic_update"]["properties"]


async def test_epic_update_rejects_status(tool):
    with pytest.raises(ValueError, match="status"):
        await tool.execute(
            {"action": "epic_update", "epic": "ALY-3", "status": "done"}, tool.ctx
        )


async def test_epic_list(tool, mock_api_client):
    mock_api_client.list_epics.return_value = fixture("epic_list")
    text = _text(
        await tool.execute(
            {"action": "epic_list", "project": "ALY", "status": "in_progress"}, tool.ctx
        )
    )
    mock_api_client.list_epics.assert_called_once_with(
        team_id=None, project_id="ALY", status="in_progress", limit=20, offset=0
    )
    assert "ALY-3  Results pipeline [in_progress] 3/5 specs done" in text


async def test_epic_get(tool, mock_api_client):
    mock_api_client.get_epic.return_value = fixture("epic")
    text = _text(
        await tool.execute(
            {"action": "epic_get", "epic": "ALY-3", "include_description": False},
            tool.ctx,
        )
    )
    assert "Goal" not in text
    assert "Next: specs.spec_create epic=ALY-3" in text


async def test_epic_get_rejects_task_key(tool):
    with pytest.raises(ValueError, match="epic expects an? epic key"):
        await tool.execute({"action": "epic_get", "epic": "ALY-3.1"}, tool.ctx)


async def test_epic_create(tool, mock_api_client):
    mock_api_client.create_epic.return_value = fixture("epic_list")
    mock_api_client.create_epic.return_value = {"data": load("epic_list")[0]}
    text = _text(
        await tool.execute(
            {
                "action": "epic_create",
                "project": "ALY",
                "title": "Results pipeline",
                "description": "Goal\\nScope",
            },
            tool.ctx,
        )
    )
    mock_api_client.create_epic.assert_called_once_with(
        {
            "project_id": "ALY",
            "title": "Results pipeline",
            "description": "Goal\nScope",
        },
        team_id=None,
    )
    assert text.startswith("Epic created: ALY-3")
    assert "Next: specs.spec_create project=ALY epic=ALY-3" in text


async def test_epic_update(tool, mock_api_client):
    mock_api_client.update_epic.return_value = {"data": load("epic_list")[0]}
    text = _text(
        await tool.execute(
            {"action": "epic_update", "epic": "ALY-3", "position": 2}, tool.ctx
        )
    )
    mock_api_client.update_epic.assert_called_once_with(
        "ALY-3", {"position": 2}, team_id=None
    )
    assert text.startswith("Epic updated: ALY-3")


async def test_epic_cancel_lists_active_specs(tool, mock_api_client):
    mock_api_client.cancel_epic.return_value = fixture("epic_cancel")
    text = _text(
        await tool.execute(
            {"action": "epic_cancel", "epic": "ALY-3", "reason": "dropped"}, tool.ctx
        )
    )
    mock_api_client.cancel_epic.assert_called_once_with(
        "ALY-3", {"reason": "dropped"}, team_id=None
    )
    assert text.splitlines()[0] == "Epic ALY-3 cancelled."
    assert "  ALY-7 [approved] Placement projections reprocessing" in text
    assert "Next: specs.spec_cancel spec=ALY-7" in text


async def test_epic_cancel_without_open_specs(tool, mock_api_client):
    result = load("epic_cancel")
    result["warnings"]["open_specs"] = []
    mock_api_client.cancel_epic.return_value = {"data": result}
    text = _text(
        await tool.execute({"action": "epic_cancel", "epic": "ALY-3"}, tool.ctx)
    )
    assert text == (
        "Epic ALY-3 cancelled.\n"
        "Team: Development [TEMA] (11111111-1111-1111-1111-111111111111)"
    )


async def test_epic_reopen_shows_recalculated_status(tool, mock_api_client):
    mock_api_client.reopen_epic.return_value = {"data": load("epic_list")[0]}
    text = _text(
        await tool.execute({"action": "epic_reopen", "epic": "ALY-3"}, tool.ctx)
    )
    mock_api_client.reopen_epic.assert_called_once_with("ALY-3", {}, team_id=None)
    assert text == "Epic ALY-3 reopened → in_progress (calculated from specs)."


async def test_epic_invalid_transition_becomes_hint(tool, mock_api_client):
    mock_api_client.cancel_epic.side_effect = api_error(
        "EPIC_INVALID_TRANSITION",
        "Epic ALY-3 is done; cancel is not allowed.",
        details={"from": "done", "action": "cancel", "allowed_actions": []},
    )
    result = await tool.execute({"action": "epic_cancel", "epic": "ALY-3"}, tool.ctx)
    assert result["isError"] is True
    text = _text(result)
    assert text.startswith("Error (EPIC_INVALID_TRANSITION): Epic ALY-3 is done")
    assert "epic_cancel is not allowed from done." in text
