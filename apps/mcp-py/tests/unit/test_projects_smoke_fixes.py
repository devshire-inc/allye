"""Regression tests for the PROD smoke-test findings on the Projects tools."""

from __future__ import annotations

import pytest

from allye_mcp.application.formatters.projects import (
    format_app_line,
    format_epic_detail,
    format_project_detail,
    utc,
)
from allye_mcp.application.formatters.specs import (
    format_spec_context,
    format_spec_detail,
    format_spec_version,
    format_versions,
)
from allye_mcp.application.formatters.tasks import (
    format_bulk_result,
    format_task_transition,
)
from allye_mcp.application.tools._projects_errors import explain_projects_error
from allye_mcp.application.tools.epics import EpicsTool
from allye_mcp.application.tools.projects import ProjectsTool
from allye_mcp.application.tools.specs import SpecsTool
from allye_mcp.application.tools.tasks import TasksTool
from allye_mcp.infrastructure.request_context import McpPrincipal, request_scope
from tests.projects_fixtures import api_error, envelope, fixture, load

# Retargeted (ALY-16 BR-01): project-entity calls never pass a team, so the
# client receives ``team_id=None``; ``default_team`` in make_context stands
# for the API default team, which these actions never read.
TEAM = "11111111-1111-1111-1111-111111111111"
ME = "33333333-3333-3333-3333-333333333333"
OTHER = "55555555-5555-5555-5555-555555555555"


@pytest.fixture()
def ctx(make_context, mock_api_client):
    return make_context(mock_api_client, default_team=TEAM)


def _runner(tool_cls, ctx):
    tool = tool_cls(ctx)

    async def _run(**args):
        return await tool.execute(args, ctx)

    return _run


@pytest.fixture()
def tasks(ctx):
    return _runner(TasksTool, ctx)


@pytest.fixture()
def specs(ctx):
    return _runner(SpecsTool, ctx)


@pytest.fixture()
def epics(ctx):
    return _runner(EpicsTool, ctx)


@pytest.fixture()
def projects(ctx):
    return _runner(ProjectsTool, ctx)


def _text(result) -> str:
    return result["content"][0]["text"]


def _principal(user_id: str) -> McpPrincipal:
    return McpPrincipal(
        issuer="https://api.allye.app/oauth/v2",
        user_id=user_id,
        tenant_id="tenant-1",
        client_id="client-1",
        resource="https://mcp.allye.app/mcp",
        grant_id=f"grant-{user_id}",
        scopes=("mcp:tools",),
        expires_at=2_000_000_000,
    )


def _task_result(to, *, frm, action, **task):
    result = load("task_transition")
    result["task"].update(key="ALY-7.3", status=to, **task)
    result["transition"] = {"action": action, "from": frm, "to": to}
    result["spec_transition"] = None
    result["epic_transition"] = None
    result["warnings"] = {"uncovered_acs": []}
    return envelope(result)


def _spec_result(to, *, frm, action, uncovered=()):
    result = load("spec_transition")
    result["transition"] = {"action": action, "from": frm, "to": to}
    result["previous_status"] = frm
    result["spec"]["status"] = to
    result["warnings"] = {"uncovered_acs": list(uncovered)}
    return envelope(result)


# 1. assignee_id="me" -------------------------------------------------------


async def test_task_update_me_resolves_from_mcp_principal(tasks, mock_api_client):
    mock_api_client.update_task.return_value = fixture("task")
    with request_scope(_principal(ME)):
        result = await tasks(action="task_update", task="ALY-7.3", assignee_id="me")
    assert result.get("isError") is not True
    mock_api_client.update_task.assert_called_once_with(
        "ALY-7.3", {"assignee_id": ME}, team_id=None
    )
    mock_api_client.get_profile.assert_not_called()


async def test_task_update_me_falls_back_to_profile(tasks, mock_api_client):
    mock_api_client.update_task.return_value = fixture("task")
    mock_api_client.get_profile.return_value = {"user": {"id": ME}}
    await tasks(action="task_update", task="ALY-7.3", assignee_id="ME")
    assert mock_api_client.update_task.call_args.args[1] == {"assignee_id": ME}


async def test_task_create_and_bulk_resolve_me(tasks, mock_api_client):
    mock_api_client.get_profile.return_value = {"data": {"user": {"id": ME}}}
    mock_api_client.create_task.return_value = fixture("task")
    await tasks(
        action="task_create",
        spec="ALY-7",
        title="Do it",
        refs=["AC-01"],
        assignee_id="me",
    )
    assert mock_api_client.create_task.call_args.args[0]["assignee_id"] == ME
    mock_api_client.bulk_create_tasks.return_value = fixture("bulk_result")
    await tasks(
        action="task_bulk_create",
        spec="ALY-7",
        tasks=[
            {"temp_id": "t1", "title": "A", "assignee_id": "me"},
            {"temp_id": "t2", "title": "B", "assignee_id": OTHER},
        ],
    )
    items = mock_api_client.bulk_create_tasks.call_args.args[1]
    assert [item["assignee_id"] for item in items] == [ME, OTHER]


async def test_me_unresolvable_is_an_actionable_error(tasks, mock_api_client):
    mock_api_client.get_profile.return_value = {}
    result = await tasks(action="task_update", task="ALY-7.3", assignee_id="me")
    assert result["isError"] is True
    assert "could not resolve 'me'" in _text(result)
    mock_api_client.update_task.assert_not_called()


async def test_task_list_keeps_me_for_the_api(tasks, mock_api_client):
    """GET /tasks accepts assignee_id=me itself: no resolution needed."""
    mock_api_client.list_tasks.return_value = fixture("task_list")
    await tasks(action="task_list", project="ALY", assignee_id="me")
    assert mock_api_client.list_tasks.call_args.kwargs["assignee_id"] == "me"
    mock_api_client.get_profile.assert_not_called()


def test_assignee_schema_advertises_me(ctx):
    branches = {
        b["properties"]["action"]["const"]: b
        for b in TasksTool(ctx).schema()["inputSchema"]["oneOf"]
    }
    for action in ("task_create", "task_update"):
        schema = str(branches[action]["properties"]["assignee_id"])
        assert "'me'" in schema and "pattern" not in schema


# 2. reason/comment aliases ---------------------------------------------------


@pytest.mark.parametrize("field", ["reason", "comment"])
async def test_task_transitions_accept_reason_and_comment(
    tasks, mock_api_client, field
):
    mock_api_client.transition_task.return_value = _task_result(
        "in_progress", frm="in_review", action="request-changes"
    )
    await tasks(action="task_request_changes", task="ALY-7.3", **{field: "fix it"})
    mock_api_client.transition_task.assert_called_once_with(
        "ALY-7.3", "request-changes", {"comment": "fix it"}, team_id=None
    )
    mock_api_client.transition_task.reset_mock()
    mock_api_client.transition_task.return_value = _task_result(
        "todo", frm="cancelled", action="reopen"
    )
    await tasks(action="task_reopen", task="ALY-7.3", **{field: "needed again"})
    mock_api_client.transition_task.assert_called_once_with(
        "ALY-7.3", "reopen", {"comment": "needed again"}, team_id=None
    )


@pytest.mark.parametrize(
    "action,route",
    [
        ("spec_cancel", "cancel"),
        ("spec_reopen", "reopen"),
        ("spec_back_to_draft", "back-to-draft"),
    ],
)
async def test_spec_transitions_map_comment_to_reason(
    specs, mock_api_client, action, route
):
    mock_api_client.transition_spec.return_value = _spec_result(
        "draft", frm="in_review", action=route
    )
    await specs(action=action, spec="ALY-7", comment="why")
    assert mock_api_client.transition_spec.call_args.args[1:3] == (
        route,
        {"reason": "why"},
    )


async def test_spec_approve_maps_reason_to_comment(specs, mock_api_client):
    mock_api_client.transition_spec.return_value = _spec_result(
        "approved", frm="in_review", action="approve"
    )
    await specs(action="spec_approve", spec="ALY-7", user_requested=True, reason="ok")
    assert mock_api_client.transition_spec.call_args.args[2] == {"comment": "ok"}


async def test_epic_cancel_maps_comment_to_reason(epics, mock_api_client):
    mock_api_client.cancel_epic.return_value = fixture("epic_cancel")
    await epics(action="epic_cancel", epic="ALY-3", comment="dropped")
    assert mock_api_client.cancel_epic.call_args.args[1] == {"reason": "dropped"}


async def test_reason_and_comment_together_are_joined(tasks, mock_api_client):
    mock_api_client.transition_task.return_value = _task_result(
        "cancelled", frm="todo", action="cancel"
    )
    await tasks(action="task_cancel", task="ALY-7.3", reason="dup", comment="see 7.4")
    assert mock_api_client.transition_task.call_args.args[2] == {
        "comment": "dup\n\nsee 7.4"
    }


def test_every_transition_advertises_both_note_fields(ctx):
    transitions = {
        TasksTool: [
            "task_start",
            "task_stop",
            "task_submit",
            "task_request_changes",
            "task_complete",
            "task_cancel",
            "task_reopen",
        ],
        SpecsTool: [
            "spec_back_to_draft",
            "spec_approve",
            "spec_cancel",
            "spec_reopen",
        ],
        EpicsTool: ["epic_cancel", "epic_reopen"],
    }
    for tool_cls, actions in transitions.items():
        tool = tool_cls(ctx)
        branches = {
            b["properties"]["action"]["const"]: b["properties"]
            for b in tool.schema()["inputSchema"]["oneOf"]
        }
        for action in actions:
            assert {"reason", "comment"} <= set(branches[action]), action
        assert "`reason` or `comment`" in tool.description


# 3. formatters ---------------------------------------------------------------


def test_app_description_is_shown():
    apps = load("apps")
    assert format_app_line(apps[0]) == (
        "allye-api · github.com/allye/allye-api · develop · Backend API"
    )
    assert "Backend API" in format_project_detail(load("project"))


async def test_app_list_and_update_show_description(projects, mock_api_client):
    mock_api_client.list_project_apps.return_value = fixture("apps")
    assert "Backend API" in _text(await projects(action="app_list", project="ALY"))
    mock_api_client.update_project_app.return_value = fixture("app")
    text = _text(
        await projects(
            action="app_update",
            project="ALY",
            app="44444444-4444-4444-4444-444444444441",
            default_branch="main",
        )
    )
    assert "Backend API" in text


def test_spec_get_shows_approval_comment():
    spec = load("spec")
    spec["approvals"][0]["comment"] = "LGTM, ship it"
    text = format_spec_detail(spec, include_content=False)
    assert 'Bento Ferreira (self, mcp): "LGTM, ship it"' in text


def test_timestamps_are_labelled_utc():
    assert utc("2026-10-01T14:02:00.000Z") == "2026-10-01 14:02 UTC"
    assert utc("2026-10-01T16:02:00+02:00") == "2026-10-01 14:02 UTC"
    assert utc(None) is None
    assert "at: 2026-10-01 14:02 UTC" in format_spec_version(
        "ALY-7", load("spec_version")
    )
    assert " UTC · " in format_versions("ALY-7", load("spec_versions"))


# 4. Next hints ---------------------------------------------------------------


async def test_spec_update_in_draft_suggests_submit(specs, mock_api_client):
    spec = load("spec")
    spec.update(status="draft", open_items=[], warnings={"uncovered_acs": []})
    mock_api_client.update_spec.return_value = envelope(spec)
    text = _text(await specs(action="spec_update", spec="ALY-7", content="x"))
    assert (
        text.splitlines()[-1] == "Next: specs.spec_submit spec=ALY-7 when it is ready."
    )


async def test_task_complete_lists_unblocked_not_blocks(tasks, mock_api_client):
    """API #19: ``unblocked`` (ready dependents) replaces the ``blocks``
    heuristic; a todo dependent still waiting on another task is not listed."""
    blocks = [
        {"id": "a", "key": "ALY-7.4", "title": "x", "status": "todo"},
        {"id": "b", "key": "ALY-7.5", "title": "y", "status": "done"},
    ]
    result = _task_result("done", frm="in_review", action="complete", blocks=blocks)
    result["data"]["unblocked"] = []
    mock_api_client.transition_task.return_value = result
    lines = _text(await tasks(action="task_complete", task="ALY-7.3")).splitlines()
    assert not any("ALY-7.4" in line for line in lines)
    assert lines[-1] == "Next: tasks.task_next"


async def test_spec_reopen_hints(specs, mock_api_client):
    mock_api_client.transition_spec.return_value = _spec_result(
        "draft", frm="cancelled", action="reopen"
    )
    text = _text(await specs(action="spec_reopen", spec="ALY-7"))
    assert text.endswith("then specs.spec_submit spec=ALY-7")
    mock_api_client.transition_spec.return_value = _spec_result(
        "in_progress", frm="done", action="reopen"
    )
    text = _text(await specs(action="spec_reopen", spec="ALY-7"))
    assert "tasks.task_create spec=ALY-7" in text.splitlines()[-1]


def test_invalid_task_transition_suggests_the_next_action():
    error = api_error(
        "TASK_INVALID_TRANSITION",
        "cannot start task ALY-7.3 from in_review",
        details={"from": "in_review"},
    )
    message = explain_projects_error(error, action="task_start", subject="ALY-7.3")
    assert message.splitlines()[-1] == "Next: tasks.task_complete task=ALY-7.3"


def test_change_note_required_suggests_retry():
    error = api_error(
        "SPEC_CHANGE_NOTE_REQUIRED", "change_note is required", status=422
    )
    message = explain_projects_error(error, action="spec_update", subject="ALY-7")
    assert message.splitlines()[-1].startswith(
        "Next: retry specs.spec_update spec=ALY-7"
    )
    assert "change_note=" in message


@pytest.mark.parametrize(
    "status,expected,absent",
    [
        ("approved", "tasks.task_next", "spec_submit"),
        ("in_progress", "tasks.task_next", "spec_submit"),
        ("draft", "specs.spec_submit spec=ALY-7", "task_next"),
        ("in_review", "ask the user to approve ALY-7", "spec_submit"),
    ],
)
def test_bulk_next_depends_on_spec_status(status, expected, absent):
    result = load("bulk_result")
    for task in result["created"] + result["existing"]:
        task["spec"]["status"] = status
    result["warnings"] = {"uncovered_acs": []}
    last = format_bulk_result("ALY-7", result, []).splitlines()[-1]
    assert expected in last and absent not in last


@pytest.mark.parametrize(
    "status,spec_statuses,expected",
    [
        ("cancelled", ["draft"], "Next: epics.epic_reopen epic=ALY-3"),
        ("done", ["done"], "Next: nothing; the epic is done"),
        ("in_progress", ["draft", "approved", "draft"], "spec_submit spec=ALY-7"),
        ("planned", ["in_review"], "approve ALY-7"),
        ("in_progress", ["approved"], "Next: specs.spec_create epic=ALY-3"),
    ],
)
def test_epic_get_next_follows_status(status, spec_statuses, expected):
    epic = load("epic")
    epic["status"] = status
    epic["specs"] = [
        {"key": f"ALY-{7 + i}", "status": s, "title": "t", "type": "functional"}
        for i, s in enumerate(spec_statuses)
    ]
    last = format_epic_detail(epic).splitlines()[-1]
    assert expected in last
    if status in ("done", "cancelled"):
        assert "spec_create" not in last
    if spec_statuses.count("draft") == 2:
        assert "(draft: ALY-7, ALY-9)" in last


# 5. task_mine defaults and empty messages --------------------------------------


async def test_task_mine_defaults_and_empty_message(tasks, mock_api_client):
    mock_api_client.list_tasks.return_value = envelope([])
    text = _text(await tasks(action="task_mine"))
    kwargs = mock_api_client.list_tasks.call_args.kwargs
    assert kwargs["include_done"] is True and kwargs["include_cancelled"] is False
    assert "cancelled hidden (include_cancelled=true)" in text
    assert "done hidden" not in text
    text = _text(await tasks(action="task_mine", include_done=False))
    assert "done hidden (include_done=true); cancelled hidden" in text


async def test_task_list_empty_mentions_hidden_done(tasks, mock_api_client):
    mock_api_client.list_tasks.return_value = envelope([])
    text = _text(
        await tasks(
            action="task_list", spec="ALY-7", include_done=False, include_cancelled=True
        )
    )
    assert text == "No tasks found in ALY-7 (done hidden (include_done=true))."
    text = _text(await tasks(action="task_list", spec="ALY-7", status="todo"))
    assert text == "No tasks found in ALY-7."


# 6. error de-duplication -----------------------------------------------------


def test_invalid_refs_message_not_repeated():
    error = api_error(
        "TASK_INVALID_REFS",
        "invalid refs for spec ALY-7: unknown AC-99 (use non-deprecated anchors "
        "of the spec)",
        status=422,
        details={"unknown": ["AC-99"], "deprecated": [], "valid": ["AC-01"]},
    )
    message = explain_projects_error(error, action="task_create", subject="ALY-7")
    assert message.count("AC-99") == 1
    assert "valid: AC-01" in message


# 7. no coverage warnings on cancelled specs ------------------------------------


def test_cancelled_spec_hides_uncovered_warnings():
    spec = load("spec")
    spec["status"] = "cancelled"
    assert "uncovered" not in format_spec_detail(spec, include_content=False)
    context = load("spec_context")
    context["spec"]["status"] = "cancelled"
    context["warnings"] = {"uncovered_acs": ["AC-04"]}
    text = format_spec_context(context, include_content=False)
    assert "Warning: uncovered" not in text
    assert "uncovered AC-04 →" not in text
    assert "spec is cancelled: specs.spec_reopen spec=ALY-7" in text


async def test_spec_cancel_transition_hides_uncovered(specs, mock_api_client):
    mock_api_client.transition_spec.return_value = _spec_result(
        "cancelled", frm="draft", action="cancel", uncovered=["AC-04"]
    )
    assert "uncovered" not in _text(await specs(action="spec_cancel", spec="ALY-7"))


def test_task_transition_on_cancelled_spec_hides_uncovered():
    result = load("task_transition")
    result["task"]["spec"]["status"] = "cancelled"
    result["spec_transition"] = None
    result["warnings"] = {"uncovered_acs": ["AC-04"]}
    assert not any("uncovered" in line for line in format_task_transition(result))
