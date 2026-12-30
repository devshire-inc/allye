"""``tasks`` tool: all 14 actions, bulk validation and API guards."""

from __future__ import annotations

import pytest

from allye_mcp.application.tools.tasks import TasksTool
from tests.projects_fixtures import api_error, envelope, fixture, fixture_error, load

# Retargeted (ALY-16 BR-01): project-entity calls never pass a team, so the
# client receives ``team_id=None``; ``default_team`` in make_context stands
# for the API default team, which these actions never read.
TEAM = "11111111-1111-1111-1111-111111111111"
USER = "33333333-3333-3333-3333-333333333333"
ACTIONS = [
    "task_list",
    "task_mine",
    "task_get",
    "task_create",
    "task_update",
    "task_bulk_create",
    "task_start",
    "task_stop",
    "task_submit",
    "task_request_changes",
    "task_complete",
    "task_cancel",
    "task_reopen",
    "task_next",
]


@pytest.fixture()
def ctx(make_context, mock_api_client):
    return make_context(mock_api_client, default_team=TEAM)


@pytest.fixture()
def tool(ctx):
    return TasksTool(ctx)


@pytest.fixture()
def run(tool, ctx):
    async def _run(**args):
        return await tool.execute(args, ctx)

    return _run


# ALY-16 [BR-10]: every write echoes the team of the API response.
TEAM_LINE = "Team: Development [TEMA] (11111111-1111-1111-1111-111111111111)"


def _text(result) -> str:
    return result["content"][0]["text"]


def _result(
    to, *, frm="todo", action="start", uncovered=(), spec_transition=None, **task
):
    result = load("task_transition")
    result["task"].update(key="ALY-7.3", status=to, **task)
    result["transition"] = {"action": action, "from": frm, "to": to}
    result["spec_transition"] = spec_transition
    result["epic_transition"] = None
    result["warnings"] = {"uncovered_acs": list(uncovered)}
    return envelope(result)


def test_fourteen_actions_with_handlers(tool):
    branches = tool.schema()["inputSchema"]["oneOf"]
    assert [b["properties"]["action"]["const"] for b in branches] == ACTIONS
    assert all(hasattr(tool, f"_handle_{action}") for action in ACTIONS)
    assert "D-14" not in tool.description and "owner" not in tool.description


async def test_task_list_forwards_include_cancelled(run, mock_api_client):
    mock_api_client.list_tasks.return_value = fixture("task_list", total=7)
    text = _text(
        await run(
            action="task_list", spec="ALY-7", include_cancelled=True, blocked=True
        )
    )
    mock_api_client.list_tasks.assert_called_once_with(
        team_id=None,
        project_id=None,
        spec_id="ALY-7",
        epic_id=None,
        status=None,
        include_done=True,
        include_cancelled=True,
        assignee_id=None,
        blocked=True,
        limit=20,
        offset=0,
    )
    assert text.splitlines()[0] == "Tasks of ALY-7 (4 of 7)"
    assert "ALY-7.3 [todo] blocked by ALY-7.2" in text


async def test_task_list_requires_project_or_spec(run):
    with pytest.raises(ValueError, match="task_list requires at least one of"):
        await run(action="task_list")


async def test_task_list_empty(run, mock_api_client):
    mock_api_client.list_tasks.return_value = envelope([])
    text = _text(await run(action="task_list", project="ALY"))
    assert "cancelled hidden" in text


async def test_task_mine_groups_by_status(run, mock_api_client):
    mock_api_client.list_tasks.return_value = fixture("task_list")
    text = _text(await run(action="task_mine", project="ALY"))
    assert mock_api_client.list_tasks.call_args.kwargs["mine"] is True
    assert mock_api_client.list_tasks.call_args.kwargs["include_cancelled"] is False
    assert text.index("in_progress (1):") < text.index("todo (2):")


async def test_task_get(run, mock_api_client):
    mock_api_client.get_task.return_value = fixture("task")
    text = _text(await run(action="task_get", task="aly-7.3"))
    mock_api_client.get_task.assert_called_once_with("ALY-7.3", team_id=None)
    assert "AC-03 WHEN fan-out" in text


async def test_task_get_rejects_spec_key(run):
    with pytest.raises(ValueError, match="task expects a task key like ALY-7.3"):
        await run(action="task_get", task="ALY-7")


async def test_task_create_sends_dependencies_in_one_call(run, mock_api_client):
    mock_api_client.create_task.return_value = fixture("task")
    text = _text(
        await run(
            action="task_create",
            spec="ALY-7",
            title="Projection fan-out",
            refs=["AC-03"],
            files=["allye-api:src/a.ts"],
            verify="bun test",
            notes="a\\nb",
            depends_on=["ALY-7.2"],
        )
    )
    mock_api_client.create_task.assert_called_once_with(
        {
            "spec_id": "ALY-7",
            "title": "Projection fan-out",
            "refs": ["AC-03"],
            "files": ["allye-api:src/a.ts"],
            "verify": "bun test",
            "notes": "a\nb",
            "depends_on_task_ids": ["ALY-7.2"],
        },
        team_id=None,
    )
    assert text.startswith("Task created: ALY-7.3 [todo]")
    assert "no refs" not in text.split("\n", 1)[1]


async def test_task_create_without_refs_warns(run, mock_api_client):
    task = load("task")
    task["refs"] = []
    mock_api_client.create_task.return_value = envelope(task)
    text = _text(await run(action="task_create", spec="ALY-7", title="Cleanup"))
    assert "Warning: task has no refs; coverage will flag it." in text


async def test_task_create_invalid_refs(run, mock_api_client):
    with pytest.raises(ValueError, match="invalid anchor 'AC-1'"):
        await run(action="task_create", spec="ALY-7", title="x", refs=["AC-1"])
    mock_api_client.create_task.side_effect = fixture_error("error_task_invalid_refs")
    text = _text(
        await run(action="task_create", spec="ALY-7", title="x", refs=["AC-09"])
    )
    assert "unknown: AC-09" in text and "spec_anchors" in text


async def test_task_update_fields_and_dependencies(run, mock_api_client):
    mock_api_client.update_task.return_value = fixture("task")
    mock_api_client.add_task_dependency.return_value = envelope(
        {"depends_on": [{"key": "ALY-7.1", "status": "done"}], "blocks": []}
    )
    mock_api_client.remove_task_dependency.return_value = envelope(
        {"depends_on": [{"key": "ALY-7.1", "status": "done"}], "blocks": []}
    )
    text = _text(
        await run(
            action="task_update",
            task="ALY-7.3",
            verify="bun t",
            add_depends_on=["ALY-7.1"],
            remove_depends_on=["ALY-7.2"],
        )
    )
    mock_api_client.update_task.assert_called_once_with(
        "ALY-7.3", {"verify": "bun t"}, team_id=None
    )
    mock_api_client.add_task_dependency.assert_called_once_with(
        "ALY-7.3", "ALY-7.1", team_id=None
    )
    mock_api_client.remove_task_dependency.assert_called_once_with(
        "ALY-7.3", "ALY-7.2", team_id=None
    )
    assert text.splitlines()[0] == "Task ALY-7.3 updated"
    assert "depends on: ALY-7.1 (done)" in text


async def test_task_update_only_dependencies_skips_patch(run, mock_api_client):
    mock_api_client.add_task_dependency.return_value = envelope({"depends_on": []})
    await run(action="task_update", task="ALY-7.3", add_depends_on=["ALY-7.1"])
    mock_api_client.update_task.assert_not_called()


async def test_task_update_requires_a_field(run):
    with pytest.raises(ValueError, match="task_update requires at least one of"):
        await run(action="task_update", task="ALY-7.3")


async def test_task_update_read_only_hint(run, mock_api_client):
    mock_api_client.update_task.side_effect = api_error(
        "TASK_READ_ONLY",
        "Task ALY-7.4 is done.",
        details={"allowed_fields": ["branch_name", "pr_url"]},
    )
    result = await run(action="task_update", task="ALY-7.4", title="New")
    assert result["isError"] is True
    text = _text(result)
    assert "ALY-7.4 is read-only: only branch_name, pr_url can change." in text
    assert "task_reopen" in text


def _bulk_items():
    return [
        {
            "temp_id": "t1",
            "title": "Add result_versions table",
            "refs": ["BR-01", "AC-01"],
            "notes": "x\\ny",
        },
        {
            "temp_id": "t2",
            "title": "Expose reprocess endpoint",
            "refs": ["AC-01"],
            "depends_on_temp_ids": ["t1"],
        },
        {"temp_id": "t3", "title": "Projection fan-out", "refs": ["AC-03"]},
    ]


async def test_task_bulk_create_idempotent_with_coverage(run, mock_api_client):
    mock_api_client.bulk_create_tasks.return_value = fixture("bulk_result")
    text = _text(
        await run(action="task_bulk_create", spec="ALY-7", tasks=_bulk_items())
    )
    sent = mock_api_client.bulk_create_tasks.call_args.args[1]
    assert sent[0] == {
        "temp_id": "t1",
        "title": "Add result_versions table",
        "refs": ["BR-01", "AC-01"],
        "notes": "x\ny",
    }
    assert sent[1]["depends_on_temp_ids"] == ["t1"]
    assert "3 tasks for ALY-7 (2 created, 1 already existed)" in text
    assert "t3 → ALY-7.3 Projection fan-out (existing, unchanged)" in text
    assert "Warning: uncovered ACs: AC-04 (does not block)" in text


async def test_task_bulk_create_local_validation(run, mock_api_client):
    items = _bulk_items()
    items[0]["depends_on_temp_ids"] = ["t2"]
    with pytest.raises(ValueError, match="Dependency cycle: t1 → t2 → t1"):
        await run(action="task_bulk_create", spec="ALY-7", tasks=items)
    too_many = [{"temp_id": f"t{i}", "title": "x"} for i in range(51)]
    with pytest.raises(ValueError, match="the limit is 50 per batch"):
        await run(action="task_bulk_create", spec="ALY-7", tasks=too_many)
    with pytest.raises(ValueError, match="temp_id"):
        await run(
            action="task_bulk_create",
            spec="ALY-7",
            tasks=[{"temp_id": "bad id!", "title": "x"}],
        )
    mock_api_client.bulk_create_tasks.assert_not_called()


async def test_task_bulk_create_api_validation(run, mock_api_client):
    mock_api_client.bulk_create_tasks.side_effect = fixture_error("error_bulk_invalid")
    text = _text(
        await run(action="task_bulk_create", spec="ALY-7", tasks=_bulk_items())
    )
    assert "item 1 (t2)" in text


async def test_task_start_with_uncovered_warning_succeeds(run, mock_api_client):
    mock_api_client.transition_task.return_value = _result(
        "in_progress",
        uncovered=["AC-04"],
        spec_transition={"key": "ALY-7", "from": "approved", "to": "in_progress"},
        assignee={"id": USER, "name": "Bento"},
    )
    text = _text(await run(action="task_start", task="ALY-7.3"))
    mock_api_client.transition_task.assert_called_once_with(
        "ALY-7.3", "start", {}, team_id=None
    )
    lines = text.splitlines()
    assert lines[0] == "ALY-7.3 → in_progress (assignee: Bento)"
    assert lines[1] == TEAM_LINE
    assert lines[2] == "Spec ALY-7 → in_progress."
    assert lines[3].startswith("Warning: uncovered ACs in ALY-7: AC-04")
    assert "verify:\n```\nbun run test:unit -- fanout\n```" in text
    assert text.endswith("Next: implement, run verify, then tasks.task_submit")


async def test_task_start_blocked(run, mock_api_client):
    mock_api_client.transition_task.side_effect = fixture_error("error_task_blocked")
    result = await run(action="task_start", task="ALY-7.3")
    assert result["isError"] is True
    assert "ALY-7.2 (in_progress)" in _text(result)


async def test_task_start_spec_not_startable(run, mock_api_client):
    mock_api_client.transition_task.side_effect = api_error(
        "TASK_SPEC_NOT_STARTABLE",
        "cannot start task ALY-7.3: spec ALY-7 is in_review",
        status=422,
        details={"spec_key": "ALY-7", "spec_status": "in_review"},
    )
    text = _text(await run(action="task_start", task="ALY-7.3"))
    assert "ALY-7 is in_review: tasks start only when the spec is approved" in text
    assert "specs.spec_approve" in text


async def test_task_stop(run, mock_api_client):
    mock_api_client.transition_task.return_value = _result(
        "todo", frm="in_progress", action="stop"
    )
    assert _text(await run(action="task_stop", task="ALY-7.3")).splitlines() == [
        "ALY-7.3 → todo",
        TEAM_LINE,
        "Next: tasks.task_next for another task, or task_start later.",
    ]


async def test_task_submit_records_pr_first(run, mock_api_client):
    mock_api_client.update_task.return_value = fixture("task")
    mock_api_client.transition_task.return_value = _result(
        "in_review", frm="in_progress", action="submit", pr_url="https://x/pr/1"
    )
    text = _text(
        await run(action="task_submit", task="ALY-7.3", pr_url="https://x/pr/1")
    )
    mock_api_client.update_task.assert_called_once_with(
        "ALY-7.3", {"pr_url": "https://x/pr/1"}, team_id=None
    )
    assert text.splitlines()[0] == "ALY-7.3 → in_review"
    assert "Reminder" not in text


async def test_task_submit_without_pr_reminds_verify(run, mock_api_client):
    mock_api_client.transition_task.return_value = _result(
        "in_review", frm="in_progress", action="submit"
    )
    text = _text(await run(action="task_submit", task="ALY-7.3"))
    mock_api_client.update_task.assert_not_called()
    assert (
        "Reminder: no PR recorded; make sure verify passed (`bun run test:unit -- fanout`)."
        in text
    )


async def test_task_request_changes(run, mock_api_client):
    mock_api_client.transition_task.return_value = _result(
        "in_progress", frm="in_review", action="request-changes"
    )
    text = _text(
        await run(action="task_request_changes", task="ALY-7.3", comment="fix")
    )
    mock_api_client.transition_task.assert_called_once_with(
        "ALY-7.3", "request-changes", {"comment": "fix"}, team_id=None
    )
    assert text.splitlines() == [
        "ALY-7.3 → in_progress",
        TEAM_LINE,
        "Next: address the requested changes, run verify, then "
        "tasks.task_submit task=ALY-7.3",
    ]


async def test_task_complete_cascades(run, mock_api_client):
    mock_api_client.transition_task.return_value = fixture("task_transition")
    text = _text(await run(action="task_complete", task="ALY-7.4"))
    assert text.splitlines() == [
        "ALY-7.4 → done",
        TEAM_LINE,
        "Spec ALY-7 is now done.",
        "Epic ALY-3 is now done.",
        "Next: tasks.task_next",
    ]


async def test_task_complete_lists_unblocked_tasks(run, mock_api_client):
    result = load("task_transition")
    # ``blocks`` alone no longer drives the hint: only ``unblocked`` does.
    result["task"]["blocks"] = [{"key": "ALY-7.9", "status": "todo"}]
    result["unblocked"] = [
        {"id": "t-5", "key": "ALY-7.5", "title": "Projection fan-out"},
        {"id": "t-6", "key": "ALY-7.6", "title": "Docs"},
    ]
    mock_api_client.transition_task.return_value = envelope(result)
    text = _text(await run(action="task_complete", task="ALY-7.4"))
    assert text.splitlines()[4:] == [
        "Unblocked: ALY-7.5 Projection fan-out",
        "Unblocked: ALY-7.6 Docs",
        "Next: tasks.task_start task=ALY-7.5 (or ALY-7.6)",
    ]
    assert "ALY-7.9" not in text


async def test_task_complete_without_unblocked_ignores_blocks(run, mock_api_client):
    result = load("task_transition")
    result["task"]["blocks"] = [{"key": "ALY-7.9", "status": "todo"}]
    result.pop("unblocked")
    mock_api_client.transition_task.return_value = envelope(result)
    text = _text(await run(action="task_complete", task="ALY-7.4"))
    assert text.splitlines()[-1] == "Next: tasks.task_next"
    assert "ALY-7.9" not in text


async def test_task_cancel_lists_unblocked_tasks(run, mock_api_client):
    result = load("task_transition")
    result["transition"] = {"action": "cancel", "from": "todo", "to": "cancelled"}
    result["task"]["status"] = "cancelled"
    for key in ("spec_transition", "epic_transition"):
        result.pop(key)
    result["unblocked"] = [{"id": "t-5", "key": "ALY-7.5", "title": "Fan-out"}]
    mock_api_client.transition_task.return_value = envelope(result)
    text = _text(await run(action="task_cancel", task="ALY-7.4"))
    assert text.splitlines() == [
        "ALY-7.4 → cancelled",
        TEAM_LINE,
        "Unblocked: ALY-7.5 Fan-out",
        "Next: tasks.task_start task=ALY-7.5",
    ]


async def test_task_complete_from_in_progress_hint(run, mock_api_client):
    mock_api_client.transition_task.side_effect = fixture_error(
        "error_task_invalid_transition"
    )
    text = _text(await run(action="task_complete", task="ALY-7.3"))
    assert "task_complete is not allowed from in_progress." in text
    assert "Allowed from in_progress: task_stop, task_submit, task_cancel." in text


async def test_task_cancel_sends_reason_as_comment_and_warns(run, mock_api_client):
    mock_api_client.transition_task.return_value = _result(
        "cancelled", action="cancel", uncovered=["AC-03"]
    )
    text = _text(await run(action="task_cancel", task="ALY-7.3", reason="obsolete"))
    mock_api_client.transition_task.assert_called_once_with(
        "ALY-7.3", "cancel", {"comment": "obsolete"}, team_id=None
    )
    assert text.splitlines()[0] == "ALY-7.3 → cancelled"
    assert text.splitlines()[1] == TEAM_LINE
    assert "AC-03" in text.splitlines()[2]
    assert text.splitlines()[-1] == (
        "Next: tasks.task_next (task_reopen brings it back to todo)."
    )


@pytest.mark.parametrize(
    "frm,to,spec_transition,expected",
    [
        (
            "cancelled",
            "todo",
            None,
            ["ALY-7.3 → todo", TEAM_LINE, "Next: tasks.task_start task=ALY-7.3"],
        ),
        (
            "done",
            "in_progress",
            {"key": "ALY-7", "from": "done", "to": "in_progress"},
            [
                "ALY-7.3 → in_progress",
                TEAM_LINE,
                "Spec ALY-7 reopened → in_progress.",
                "Next: implement the fix, run verify, then "
                "tasks.task_submit task=ALY-7.3",
            ],
        ),
    ],
)
async def test_task_reopen(run, mock_api_client, frm, to, spec_transition, expected):
    mock_api_client.transition_task.return_value = _result(
        to, frm=frm, action="reopen", spec_transition=spec_transition
    )
    assert (
        _text(await run(action="task_reopen", task="ALY-7.3")).splitlines() == expected
    )


async def test_task_next(run, mock_api_client):
    mock_api_client.next_task.return_value = fixture("task_next")
    text = _text(await run(action="task_next", project="ALY"))
    mock_api_client.next_task.assert_called_once_with(
        team_id=None, project_id="ALY", spec_id=None, assignee_id="me"
    )
    assert text.startswith("ALY-7.4 Retry on failure [todo]")
    assert text.endswith(
        "Next: specs.spec_context spec=ALY-7 then tasks.task_start task=ALY-7.4"
    )


async def test_task_next_none_explains(run, mock_api_client):
    mock_api_client.next_task.return_value = envelope(
        {"task": None, "reason": "no_ready_tasks"}
    )
    text = _text(await run(action="task_next", spec="ALY-7", assignee=USER))
    assert mock_api_client.next_task.call_args.kwargs["assignee_id"] == USER
    assert text.startswith("No ready task")


async def test_task_next_rejects_bad_assignee(run):
    with pytest.raises(ValueError, match="assignee"):
        await run(action="task_next", assignee="bento")


async def test_task_next_any_assignee_sends_no_filter(run, mock_api_client):
    mock_api_client.next_task.return_value = envelope(
        {"task": None, "reason": "no_ready_tasks"}
    )
    text = _text(await run(action="task_next", project="ALY", assignee="any"))
    assert mock_api_client.next_task.call_args.kwargs["assignee_id"] is None
    assert text.startswith("No ready task (no_ready_tasks)")


async def test_task_update_clear_sends_null(run, mock_api_client):
    mock_api_client.update_task.return_value = fixture("task")
    await run(
        action="task_update",
        task="ALY-7.3",
        notes="new",
        clear=["assignee_id", "pr_url"],
    )
    mock_api_client.update_task.assert_called_once_with(
        "ALY-7.3",
        {"notes": "new", "assignee_id": None, "pr_url": None},
        team_id=None,
    )
    with pytest.raises(ValueError, match="cannot set and clear notes"):
        await run(action="task_update", task="ALY-7.3", notes="x", clear=["notes"])


async def test_task_update_rejects_pr_url_without_protocol(run, mock_api_client):
    with pytest.raises(ValueError, match="pr_url"):
        await run(action="task_update", task="ALY-7.3", pr_url="github.com/x/pull/1")
    mock_api_client.update_task.assert_not_called()


async def test_task_list_by_epic_and_me(run, mock_api_client):
    mock_api_client.list_tasks.return_value = fixture("task_list")
    await run(action="task_list", epic="ALY-3", assignee_id="me")
    kwargs = mock_api_client.list_tasks.call_args.kwargs
    assert kwargs["epic_id"] == "ALY-3" and kwargs["assignee_id"] == "me"


async def test_task_bulk_create_existing_deps_and_duplicate_titles(
    run, mock_api_client
):
    mock_api_client.bulk_create_tasks.return_value = fixture("bulk_result")
    items = _bulk_items()
    items[2]["depends_on_task_ids"] = ["aly-7.1"]
    items[2]["position"] = 5
    await run(action="task_bulk_create", spec="ALY-7", tasks=items)
    sent = mock_api_client.bulk_create_tasks.call_args.args[1]
    assert sent[2]["depends_on_task_ids"] == ["ALY-7.1"]
    assert sent[2]["position"] == 5
    items[1]["title"] = items[0]["title"]
    with pytest.raises(ValueError, match="duplicate title"):
        await run(action="task_bulk_create", spec="ALY-7", tasks=items)


# ---- ALY-16 [AC-12]: lists without a project filter show the team prefix ----


async def test_ac12_task_list_without_project_shows_each_team_prefix(
    run, mock_api_client
):
    mock_api_client.list_tasks.return_value = fixture("task_list")
    text = _text(await run(action="task_list", spec="ALY-7"))
    assert "\n[TEMA] ALY-7.3 [todo] blocked by ALY-7.2" in text


async def test_ac12_task_list_with_project_is_unchanged(run, mock_api_client):
    mock_api_client.list_tasks.return_value = fixture("task_list")
    text = _text(await run(action="task_list", project="ALY"))
    assert "[TEMA]" not in text
    assert "\nALY-7.3 [todo]" in text


async def test_ac12_task_mine_without_project_shows_the_team_prefix(
    run, mock_api_client
):
    mock_api_client.list_tasks.return_value = fixture("task_list")
    assert "  [TEMA] ALY-7.3" in _text(await run(action="task_mine"))
    assert "[TEMA]" not in _text(await run(action="task_mine", project="ALY"))
