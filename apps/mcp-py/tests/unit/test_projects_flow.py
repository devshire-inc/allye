"""End-to-end Projects flow through the registry with an in-memory API.

Same scenario as the e2e plan (MCP-17/18): it validates how the tools chain
(``Next:`` hints, guards turned into actionable errors, warnings).
"""

from __future__ import annotations

import pytest

from allye_mcp.application.tool_registry import build_default_registry

TEAM = "11111111-1111-1111-1111-111111111111"
SPEC_WITH_QUESTION = """# Reprocessing

## Business rules
- [BR-01] Only current results are projected.

## Acceptance criteria
- [AC-01] WHEN a result is reprocessed THE SYSTEM SHALL create a new version.
- [AC-02] WHEN the projection fails THE SYSTEM SHALL retry.

## Open questions
- [Q-01] What is the SLA?
"""
SPEC_READY = SPEC_WITH_QUESTION.replace(
    "[Q-01] What is the SLA?", "[Q-01] (resolved) What is the SLA? → 5 min"
)


@pytest.fixture()
def call(make_context, fake_projects_api):
    context = make_context(fake_projects_api, default_team=TEAM)
    registry = build_default_registry(context)

    async def _call(tool: str, **arguments):
        try:
            result = await registry.execute(tool, arguments, context)
        except ValueError as exc:  # the MCP server returns these as isError text
            return True, f"Error: {exc}"
        return result.get("isError", False), result["content"][0]["text"]

    return _call


async def test_full_projects_flow(call, fake_projects_api):
    ok = await call("projects", action="project_create", name="Allye", key="ALY")
    assert ok[0] is False and "Next: projects.app_create project=ALY" in ok[1]

    await call("projects", action="app_create", project="ALY", name="allye-api")
    await call("projects", action="app_create", project="ALY", name="allye-legacy")
    _, archived = await call(
        "projects", action="app_archive", project="ALY", app="allye-legacy"
    )
    assert archived.startswith("App archived: allye-legacy")
    _, apps = await call("projects", action="app_list", project="ALY")
    assert "allye-api" in apps and "allye-legacy" not in apps

    _, epic = await call("epics", action="epic_create", project="ALY", title="Results")
    assert epic.startswith("Epic created: ALY-1  Results [planned]")

    is_error, text = await call(
        "specs",
        action="spec_create",
        project="ALY",
        title="Reprocess",
        type="functional",
        apps=["allye-legacy"],
    )
    assert is_error and "PROJECT_APP_ARCHIVED" in text and "app_unarchive" in text
    await call("projects", action="app_unarchive", project="ALY", app="allye-legacy")

    _, created = await call(
        "specs",
        action="spec_create",
        project="ALY",
        title="Reprocess",
        type="functional",
        content=SPEC_WITH_QUESTION,
        apps=["allye-api", "allye-legacy"],
    )
    assert created.startswith("Spec created: ALY-2 [draft] v1")
    assert "open: Q-01" in created

    _, moved = await call("specs", action="spec_update", spec="ALY-2", epic="ALY-1")
    assert "Moved to ALY-1" in moved

    is_error, text = await call("specs", action="spec_submit", spec="ALY-2")
    assert is_error and "Open items: Q-01 (line 11)" in text
    assert "`[Q-NN] (resolved) …`" in text

    await call("specs", action="spec_update", spec="ALY-2", content=SPEC_READY)
    _, submitted = await call("specs", action="spec_submit", spec="ALY-2")
    assert submitted.startswith("ALY-2: draft → in_review (v2). Approval needed")
    assert "Warning: uncovered ACs: AC-01, AC-02" in submitted

    _, bulk = await call(
        "tasks",
        action="task_bulk_create",
        spec="ALY-2",
        tasks=[
            {"temp_id": "t1", "title": "Versions table", "refs": ["BR-01", "AC-01"]},
            {
                "temp_id": "t2",
                "title": "Reprocess endpoint",
                "refs": ["AC-01"],
                "depends_on_temp_ids": ["t1"],
                "verify": "bun test",
            },
            {"temp_id": "t3", "title": "Docs", "depends_on_temp_ids": ["t2"]},
        ],
    )
    assert "3 tasks for ALY-2 (3 created, 0 already existed)" in bulk
    assert "t2 → ALY-2.2 Reprocess endpoint (after ALY-2.1)" in bulk
    assert "Warning: uncovered ACs: AC-02 (does not block)" in bulk

    is_error, text = await call("tasks", action="task_start", task="ALY-2.1")
    assert is_error and "TASK_SPEC_NOT_STARTABLE" in text and "spec_approve" in text

    is_error, text = await call("specs", action="spec_approve", spec="ALY-2")
    assert "user_requested" in text
    _, approved = await call(
        "specs", action="spec_approve", spec="ALY-2", user_requested=True
    )
    assert approved.startswith(
        "Approval recorded on ALY-2 v2 (self-approval, source: mcp).\n"
        "ALY-2: in_review → approved"
    )

    _, nxt = await call("tasks", action="task_next", project="ALY")
    assert nxt.startswith("ALY-2.1 Versions table [todo]")
    assert "tasks.task_start task=ALY-2.1" in nxt

    is_error, text = await call("tasks", action="task_start", task="ALY-2.2")
    assert is_error and "Blocked by: ALY-2.1 (todo)" in text

    _, cancelled = await call("tasks", action="task_cancel", task="ALY-2.1")
    assert cancelled.startswith("ALY-2.1 → cancelled")
    assert "Unblocked: ALY-2.2 Reprocess endpoint" in cancelled
    _, nxt = await call("tasks", action="task_next", spec="ALY-2")
    assert nxt.startswith("ALY-2.2 ")
    _, reopened = await call("tasks", action="task_reopen", task="ALY-2.1")
    assert reopened.startswith("ALY-2.1 → todo")

    _, started = await call("tasks", action="task_start", task="ALY-2.1")
    lines = started.splitlines()
    assert lines[0] == "ALY-2.1 → in_progress (assignee: Bento)"
    assert lines[1] == "Spec ALY-2 → in_progress."
    assert lines[2] == "Epic ALY-1 → in_progress."
    assert lines[3].startswith("Warning: uncovered ACs in ALY-2: AC-02")

    is_error, text = await call("tasks", action="task_complete", task="ALY-2.1")
    assert is_error and "Allowed from in_progress: task_stop, task_submit" in text

    unblocks = {"ALY-2.1": "ALY-2.2 Reprocess endpoint", "ALY-2.2": "ALY-2.3 Docs"}
    for key in ("ALY-2.1", "ALY-2.2", "ALY-2.3"):
        if key != "ALY-2.1":
            await call("tasks", action="task_start", task=key)
        await call("tasks", action="task_submit", task=key)
        _, done = await call("tasks", action="task_complete", task=key)
        assert done.startswith(f"{key} → done")
        if key in unblocks:
            assert f"Unblocked: {unblocks[key]}" in done
            assert done.endswith(f"Next: tasks.task_start task={unblocks[key][:7]}")
    assert "Spec ALY-2 is now done." in done
    assert "Epic ALY-1 is now done." in done

    _, epic = await call("epics", action="epic_get", epic="ALY-1")
    assert epic.startswith("ALY-1 Results [done]")

    is_error, text = await call("epics", action="epic_cancel", epic="ALY-1")
    assert is_error and "EPIC_INVALID_TRANSITION" in text

    _, loose = await call(
        "specs",
        action="spec_create",
        project="ALY",
        title="Follow-up",
        type="technical",
        content="x",
        epic="ALY-1",
    )
    _, cancel = await call("epics", action="epic_cancel", epic="ALY-1")
    assert cancel.startswith("Epic ALY-1 cancelled.")
    assert "ALY-3 [draft] Follow-up" in cancel
    await call("specs", action="spec_cancel", spec="ALY-3")
    _, reopen = await call("epics", action="epic_reopen", epic="ALY-1")
    assert reopen == "Epic ALY-1 reopened → done (calculated from specs)."
