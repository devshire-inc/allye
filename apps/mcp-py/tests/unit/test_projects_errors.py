"""Projects API error codes → actionable English messages (Appendix B)."""

from __future__ import annotations

import pytest

from allye_mcp.application.tools._projects_base import ProjectsActionTool
from allye_mcp.application.tools._projects_errors import (
    SPEC_ALLOWED_ACTIONS,
    TASK_ALLOWED_ACTIONS,
    explain_projects_error,
)
from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.auth.errors import McpHttpError
from tests.projects_fixtures import api_error, fixture_error


def _explain(error, action="x", subject="ALY-7"):
    return explain_projects_error(error, action=action, subject=subject)


def test_open_items_lists_anchors_and_lines():
    message = _explain(fixture_error("error_spec_open_items"), "spec_submit")
    assert message.splitlines()[0] == (
        "Error (SPEC_HAS_OPEN_ITEMS): spec ALY-7 has open items: Q-02, "
        "[NEEDS CLARIFICATION] at line 41"
    )
    # The API message has no question lines: details add them.
    assert "Open items: Q-02 (line 12), [NEEDS CLARIFICATION] at line 41" in message
    assert (
        "Next: mark answered questions as `[Q-NN] (resolved) …` or remove them"
        in message
    )
    assert "spec_update, then spec_submit spec=ALY-7 again" in message


def test_open_items_without_marker_field_still_renders():
    error = api_error(
        "SPEC_HAS_OPEN_ITEMS",
        "spec ALY-7 has open items",
        status=422,
        details={
            "open_items": [
                {"type": "question", "anchor": "Q-03", "line": 7},
                {"type": "needs_clarification", "line": 9},
            ]
        },
    )
    message = _explain(error, "spec_submit")
    assert "Open items: Q-03 (line 7), [NEEDS CLARIFICATION] at line 9" in message


def test_validation_failed_lists_field_errors():
    error = api_error(
        "VALIDATION_FAILED",
        "Validation failed: title must be shorter than or equal to 300 characters; "
        "property foo should not exist",
        status=400,
        details={
            "fields": [
                {
                    "field": "title",
                    "constraints": ["maxLength"],
                    "messages": [
                        "title must be shorter than or equal to 300 characters"
                    ],
                },
                {
                    "field": "tasks.0.foo",
                    "constraints": ["whitelistValidation"],
                    "messages": [],
                },
            ]
        },
    )
    lines = _explain(error, "spec_update").splitlines()
    assert lines[0].startswith("Error (VALIDATION_FAILED): Validation failed:")
    # Field lines stay even though the message repeats their words.
    assert lines[1:] == [
        "title: title must be shorter than or equal to 300 characters",
        "tasks.0.foo: whitelistValidation",
        "Next: fix those fields and retry.",
    ]


@pytest.mark.parametrize(
    ("mode", "required", "expected"),
    [
        ("any", ["projects:update"], "Missing permission: projects:update."),
        (
            "any",
            ["projects:update", "specs:update"],
            "Missing permission: one of projects:update, specs:update.",
        ),
        (
            "all",
            ["projects:insert", "projects:update"],
            "Missing permission: projects:insert, projects:update.",
        ),
    ],
)
def test_missing_permission_names_the_permission(mode, required, expected):
    error = api_error(
        "MISSING_PERMISSION",
        "Insufficient permissions",
        status=403,
        details={"required": required, "mode": mode},
    )
    message = _explain(error, "spec_update")
    assert expected in message
    # Retargeted (ALY-16 NFR-02): the team follows the project, so switching
    # cannot help; an admin of the project's team must grant it.
    assert "Next: ask an admin of the project's team to grant it." in message
    assert "team_switch" not in message


def test_missing_permission_on_project_create_points_to_team_id_or_default():
    error = api_error(
        "MISSING_PERMISSION",
        "Insufficient permissions",
        status=403,
        details={"required": ["projects:insert"]},
    )
    message = _explain(error, "project_create")
    assert "Missing permission: projects:insert." in message
    assert (
        "Next: ask a team admin to grant it, or pass the team_id of a team where "
        "you have it (or set it with team_set_default)." in message
    )
    assert "team_switch" not in message


def test_forbidden_team_says_switch_team_or_manage():
    error = api_error(
        "FORBIDDEN_TEAM",
        "MANAGE permission required to operate on other teams",
        status=403,
        details={
            "module": "projects",
            "action": "update",
            "team_id": "team-2",
            "required": "projects:manage",
        },
    )
    message = _explain(error, "task_start", "ALY-7.3")
    assert "ALY-7.3 belongs to another team (team team-2)" in message
    assert "needs projects:manage" in message
    # Retargeted (ALY-16 NFR-02): the team follows the project, so switching
    # teams cannot help; the hint points to an admin and never to team_switch.
    assert (
        "Next: ask an admin for projects:manage, or to add you to that team." in message
    )
    assert "team_switch" not in message


_TEAMS_DETAILS = {
    "teams": [
        {"id": "t-1", "name": "Development", "prefix": "DEV"},
        {"id": "t-2", "name": "ShopApp", "prefix": "SHOP"},
    ]
}


@pytest.mark.parametrize("action", ["spec_get", "task_start", "epic_list"])
def test_team_selection_required_on_entity_actions_says_contact_an_admin(action):
    error = api_error(
        "TEAM_SELECTION_REQUIRED", "Team selection required", details=_TEAMS_DETAILS
    )
    message = _explain(error, action)
    assert (
        "The API still requires a team selection for this call; project, "
        "epic, spec and task calls should follow the project's team. The API "
        "is probably not updated yet." in message
    )
    assert "Next: contact an admin." in message
    assert "team_switch" not in message
    assert "team_set_default" not in message


def test_team_selection_required_on_project_create_points_to_default_or_team_id():
    error = api_error(
        "TEAM_SELECTION_REQUIRED", "Team selection required", details=_TEAMS_DETAILS
    )
    message = _explain(error, "project_create")
    # Retargeted (ALY-16.6): the team list uses the single tool_base format
    # "<name> [<prefix>] (<id>)" (NFR-02/BR-02 error).
    assert "Your teams:\n  - Development [DEV] (t-1)" in message
    assert (
        'Next: set a default team with team.team_set_default team_query="<name>" '
        '(e.g. team_query="Development"), or pass team_id on this call.' in message
    )
    assert "team_switch" not in message


@pytest.mark.parametrize(
    ("code", "hint"),
    [
        ("COMMENT_NOT_FOUND", "list the comments again"),
        ("COMMENT_NOT_AUTHOR", "Only the author can edit or delete a comment"),
    ],
)
def test_comment_codes_have_hints(code, hint):
    assert hint in _explain(api_error(code, "comment c-1", status=403))


def test_task_blocked_lists_blockers():
    message = _explain(fixture_error("error_task_blocked"), "task_start", "ALY-7.3")
    # The API message already names the blocker: no duplicate details line.
    assert message.count("ALY-7.2 (in_progress)") == 1
    assert "Blocked by:" not in message
    assert "task_next" in message


def test_task_invalid_transition_uses_allowed_actions_from_details():
    message = _explain(
        fixture_error("error_task_invalid_transition"), "task_complete", "ALY-7.3"
    )
    assert "task_complete is not allowed from in_progress." in message
    assert "Allowed from in_progress: task_stop, task_submit, task_cancel." in message


def test_spec_invalid_transition_falls_back_to_local_table():
    error = api_error(
        "SPEC_INVALID_TRANSITION", "Not allowed.", details={"from": "done"}
    )
    message = _explain(error, "spec_cancel")
    assert "spec_cancel is not allowed from done." in message
    assert "Allowed from done: spec_reopen." in message


def test_invalid_transition_maps_api_action_names():
    error = api_error(
        "SPEC_INVALID_TRANSITION",
        "Not allowed.",
        details={"from": "in_review", "allowed_actions": ["approve", "back-to-draft"]},
    )
    assert "spec_approve, spec_back_to_draft" in _explain(error, "spec_submit")


def test_epic_invalid_transition():
    error = api_error(
        "EPIC_INVALID_TRANSITION", "Epic is not cancelled.", details={"from": "planned"}
    )
    message = _explain(error, "epic_reopen", "ALY-3")
    assert "epic_reopen is not allowed from planned." in message
    assert "Allowed from planned: epic_cancel." in message


def test_invalid_refs_cycle_and_bulk_details():
    refs = _explain(fixture_error("error_task_invalid_refs"), "task_create")
    assert "unknown: AC-09 · deprecated: BR-07 · valid: AC-01, AC-04, BR-01" in refs
    cycle = _explain(fixture_error("error_dependency_cycle"), "task_update")
    assert cycle.count("ALY-7.2 → ALY-7.3 → ALY-7.2") == 1
    assert "Cycle:" not in cycle
    bulk = _explain(fixture_error("error_bulk_invalid"), "task_bulk_create")
    assert bulk.count("item 1 (t2): unknown depends_on_temp_id t9") == 1


def test_bulk_batch_level_problem_and_invalid_refs_items():
    batch = _explain(
        api_error(
            "BULK_INVALID",
            "invalid bulk request: at most 50 tasks per request (got 51)",
            details={
                "items": [
                    {
                        "index": -1,
                        "temp_id": None,
                        "reason": "at most 50 tasks per request (got 51)",
                    }
                ]
            },
        ),
        "task_bulk_create",
    )
    assert batch.count("at most 50 tasks per request (got 51)") == 1
    assert "batch:" not in batch
    refs = _explain(
        api_error(
            "TASK_INVALID_REFS",
            "invalid refs for spec ALY-7: unknown AC-09",
            details={
                "unknown": ["AC-09"],
                "deprecated": [],
                "valid": ["AC-01"],
                "items": [
                    {
                        "index": 2,
                        "temp_id": "t3",
                        "unknown": ["AC-09"],
                        "deprecated": [],
                    }
                ],
            },
        ),
        "task_bulk_create",
    )
    assert "item 2 (t3): unknown AC-09" in refs


def test_hints_use_structured_details():
    def explain(code, details, action="x", subject="ALY-7"):
        return _explain(api_error(code, "No.", details=details), action, subject)

    assert "ALY-7 is read-only (cancelled)" in explain(
        "SPEC_READ_ONLY",
        {"status": "cancelled", "allowed_actions": ["reopen"]},
        "spec_update",
    )
    reopen = explain(
        "SPEC_READ_ONLY",
        {"status": "cancelled", "allowed_actions": ["reopen"]},
        "task_reopen",
        "ALY-7.2",
    )
    assert "The spec of ALY-7.2 is cancelled." in reopen
    assert "specs.spec_reopen on the spec first" in reopen
    assert "The spec is done and accepts no new tasks." in explain(
        "SPEC_NOT_ACCEPTING_TASKS", {"status": "done", "allowed_actions": ["reopen"]}
    )
    assert "ALY-7 is in_review: tasks start only" in explain(
        "TASK_SPEC_NOT_STARTABLE",
        {"spec_key": "ALY-7", "spec_status": "in_review"},
        "task_start",
        "ALY-7.1",
    )
    assert "ALY-7.1 cannot depend on BIL-2.1." in explain(
        "DEPENDENCY_CROSS_PROJECT", {"task_key": "ALY-7.1", "depends_on_key": "BIL-2.1"}
    )
    assert "a new task cannot depend on BIL-2.1." in explain(
        "DEPENDENCY_CROSS_PROJECT", {"task_key": None, "depends_on_key": "BIL-2.1"}
    )
    assert "ALY-7 cannot depend on BIL-3." in explain(
        "DEPENDENCY_CROSS_PROJECT", {"spec_key": "ALY-7", "depends_on_key": "BIL-3"}
    )
    assert "Archived: allye-legacy." in explain(
        "PROJECT_APP_ARCHIVED", {"app_ids": ["x"], "names": ["allye-legacy"]}
    )
    assert "Not members: u1." in explain("USER_NOT_TEAM_MEMBER", {"user_ids": ["u1"]})
    assert "Duplicated: AC-01." in explain(
        "SPEC_DUPLICATE_ANCHOR", {"anchors": ["AC-01"]}
    )


@pytest.mark.parametrize(
    "code,expected",
    [
        ("PROJECT_KEY_TAKEN", "pick another 2-10 char uppercase key"),
        ("PROJECT_NAME_TAKEN", "another project name"),
        ("PROJECT_APP_NAME_TAKEN", "app_list include_archived=true"),
        ("PROJECT_APP_ARCHIVED", "projects.app_unarchive"),
        ("PROJECT_ARCHIVED", "unarchive it in the web app"),
        ("EPIC_CANCELLED", "epics.epic_reopen"),
        ("SPEC_EMPTY_CONTENT", "write the content with spec_update"),
        ("SPEC_APPROVAL_NOT_FOUND", "only removes your own approval"),
        ("SPEC_ALREADY_APPROVED", "Nothing to do"),
        ("SPEC_READ_ONLY", "ALY-7 is read-only (done/cancelled)"),
        ("SPEC_CHANGE_NOTE_REQUIRED", "requires change_note"),
        ("SPEC_NOT_ACCEPTING_TASKS", "specs.spec_reopen"),
        ("TASK_SPEC_NOT_STARTABLE", "specs.spec_approve"),
        ("DEPENDENCY_CROSS_PROJECT", "same project"),
        ("USER_NOT_TEAM_MEMBER", "team_members"),
        # Retargeted (ALY-16 NFR-02): on a project-entity action the API should
        # not ask for a team any more; the hint now points to an admin.
        ("TEAM_SELECTION_REQUIRED", "contact an admin"),
        ("SPEC_NOT_FOUND", "specs.spec_list"),
    ],
)
def test_hint_per_code(code, expected):
    message = _explain(api_error(code, "API says no."))
    assert message.startswith(f"Error ({code}): API says no.")
    assert expected in message


def test_task_read_only_and_version_conflict():
    read_only = _explain(
        api_error(
            "TASK_READ_ONLY", "Read only.", details={"allowed_fields": ["pr_url"]}
        ),
        "task_update",
        "ALY-7.4",
    )
    assert "ALY-7.4 is read-only: only pr_url can change." in read_only
    detailed = _explain(
        api_error(
            "TASK_READ_ONLY",
            "Read only.",
            details={
                "status": "done",
                "allowed_fields": ["branch_name", "pr_url"],
                "rejected_fields": ["title"],
            },
        ),
        "task_update",
        "ALY-7.4",
    )
    assert "ALY-7.4 is read-only (done): only branch_name, pr_url" in detailed
    assert "Rejected: title." in detailed
    assert "task_reopen" in read_only
    conflict = _explain(
        api_error("SPEC_VERSION_CONFLICT", "Stale.", details={"current_version": 5})
    )
    assert "Current version: v5." in conflict


def test_unknown_code_keeps_clean_message():
    error = AllyeApiError("HTTP 422 calling /api/specs: weird thing", status_code=422)
    assert _explain(error) == "Error: weird thing"
    error = api_error("SOMETHING_NEW", "New rule.")
    assert _explain(error) == "Error (SOMETHING_NEW): New rule."


def test_fallback_tables_mirror_state_machines():
    assert "task_complete" not in TASK_ALLOWED_ACTIONS["in_progress"]
    assert TASK_ALLOWED_ACTIONS["cancelled"] == ["task_reopen"]
    assert SPEC_ALLOWED_ACTIONS["cancelled"] == ["spec_reopen"]
    # remove-approval is allowed while in_review/approved/in_progress (API F2).
    for status in ("in_review", "approved", "in_progress"):
        assert "spec_remove_approval" in SPEC_ALLOWED_ACTIONS[status]


class _Raising(ProjectsActionTool):
    name = "raising"
    description = "x"

    def __init__(self, error):
        self.error = error
        from typing import Literal

        from allye_mcp.application.tools._projects_types import (
            ProjectsRequestBase,
            SpecRef,
        )

        class Req(ProjectsRequestBase):
            action: Literal["spec_submit"]
            spec: SpecRef

        self.request_models = {"spec_submit": Req}

    async def _handle_spec_submit(self, payload, context):
        raise self.error


async def test_tool_converts_api_errors_to_is_error_text():
    tool = _Raising(fixture_error("error_spec_open_items"))
    result = await tool.execute({"action": "spec_submit", "spec": "ALY-7"}, None)
    assert result["isError"] is True
    assert result["content"][0]["text"].startswith("Error (SPEC_HAS_OPEN_ITEMS)")


async def test_tool_reraises_mcp_http_error():
    tool = _Raising(McpHttpError(403, "MCP_FORBIDDEN", "nope"))
    with pytest.raises(McpHttpError):
        await tool.execute({"action": "spec_submit", "spec": "ALY-7"}, None)


async def test_tool_turns_missing_permission_into_is_error_text():
    error = api_error(
        "MISSING_PERMISSION",
        "Insufficient permissions: requires projects:update",
        status=403,
        details={"required": ["projects:update"], "mode": "any"},
    )
    result = await _Raising(error).execute(
        {"action": "spec_submit", "spec": "ALY-7"}, None
    )
    assert result["isError"] is True
    text = result["content"][0]["text"]
    assert text.startswith("Error (MISSING_PERMISSION): Insufficient permissions")
    # Retargeted (ALY-16 NFR-02): entity actions point to the project's team.
    assert "Next: ask an admin of the project's team to grant it." in text
    assert "team_switch" not in text
