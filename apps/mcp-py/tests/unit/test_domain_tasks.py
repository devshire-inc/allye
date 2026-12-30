"""TaskService wrappers and bulk validation."""

from __future__ import annotations

import pytest

from allye_mcp.domain.tasks import TaskService, validate_bulk
from tests.projects_fixtures import envelope, fixture


@pytest.fixture()
def tasks(mock_api_client):
    return TaskService(mock_api_client)


def _item(temp_id, *deps):
    return {"temp_id": temp_id, "title": temp_id, "depends_on_temp_ids": list(deps)}


def test_valid_batch_has_no_problems():
    assert (
        validate_bulk([_item("t1"), _item("t2", "t1"), _item("t3", "t1", "t2")]) == []
    )


def test_cycle_is_reported_with_path():
    problems = validate_bulk([_item("t1", "t2"), _item("t2", "t1")])
    assert problems == ["Dependency cycle: t1 → t2 → t1"]


def test_longer_cycle():
    problems = validate_bulk([_item("t1"), _item("t2", "t3"), _item("t3", "t2")])
    assert problems == ["Dependency cycle: t2 → t3 → t2"]


def test_size_duplicates_unknown_and_self():
    assert "limit is 50" in validate_bulk([_item(f"t{i}") for i in range(51)])[0]
    assert validate_bulk([]) == ["tasks must contain 1-50 items"]
    problems = validate_bulk([_item("t1"), _item("t1"), _item("t2", "t9", "t2")])
    assert "item 1 (t1): duplicate temp_id (also item 0)" in problems
    assert "item 2 (t2): depends_on_temp_ids has unknown 't9'" in problems
    assert "item 2 (t2): depends on itself" in problems


def test_accepts_objects_with_attributes():
    class Item:
        def __init__(self, temp_id, deps):
            self.temp_id = temp_id
            self.title = f"Task {temp_id}"
            self.depends_on_temp_ids = deps

    assert validate_bulk([Item("a", []), Item("b", ["a"])]) == []


def test_rejects_duplicate_titles_in_batch():
    problems = validate_bulk(
        [{"temp_id": "a", "title": "Same"}, {"temp_id": "b", "title": " Same "}]
    )
    assert problems == ["item 1 (b): duplicate title (also item 0)"]


async def test_next_forwards_filters_and_handles_null_task(tasks, mock_api_client):
    mock_api_client.next_task.return_value = envelope(
        {"task": None, "reason": "no_ready_tasks"}
    )
    result = await tasks.next(project="ALY", spec=None)
    mock_api_client.next_task.assert_called_once_with(
        team_id=None, project_id="ALY", spec_id=None, assignee_id="me"
    )
    assert result == {"task": None, "reason": "no_ready_tasks"}


async def test_next_returns_task(tasks, mock_api_client):
    mock_api_client.next_task.return_value = fixture("task_next")
    result = await tasks.next(spec="ALY-7", assignee="me")
    assert result["task"]["key"] == "ALY-7.4"


async def test_mine_defaults_match_task_list(tasks, mock_api_client):
    """Same defaults as task_list and the API: done shown, cancelled hidden."""
    mock_api_client.list_tasks.return_value = fixture("task_list")
    page = await tasks.mine(project="ALY")
    mock_api_client.list_tasks.assert_called_once_with(
        team_id=None,
        mine=True,
        project_id="ALY",
        include_done=True,
        include_cancelled=False,
        limit=20,
    )
    assert page.total == 4


async def test_dependency_changes_use_target_in_path(tasks, mock_api_client):
    mock_api_client.add_task_dependency.return_value = {"depends_on": []}
    mock_api_client.remove_task_dependency.return_value = {"depends_on": []}
    await tasks.apply_dependency_changes(
        "ALY-7.3", add=["ALY-7.1"], remove=["ALY-7.2"], team_id="t1"
    )
    mock_api_client.add_task_dependency.assert_called_once_with(
        "ALY-7.3", "ALY-7.1", team_id="t1"
    )
    mock_api_client.remove_task_dependency.assert_called_once_with(
        "ALY-7.3", "ALY-7.2", team_id="t1"
    )


async def test_transition_and_bulk(tasks, mock_api_client):
    mock_api_client.transition_task.return_value = fixture("task_transition")
    mock_api_client.bulk_create_tasks.return_value = fixture("bulk_result")
    result = await tasks.transition("ALY-7.4", "complete")
    assert result["spec_transition"]["to"] == "done"
    bulk = await tasks.bulk_create("ALY-7", [{"temp_id": "t1", "title": "A"}])
    # temp_id_map points to task ids (UUIDs), not keys.
    assert bulk["temp_id_map"]["t1"] == "aaaaaaaa-0000-0000-0000-000000000001"
