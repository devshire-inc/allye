"""Task formatters: line, detail, start context, transitions, bulk (§5)."""

from __future__ import annotations

from allye_mcp.application.formatters.tasks import (
    format_bulk_result,
    format_task_detail,
    format_task_line,
    format_task_start_context,
    format_task_transition,
    group_by_status,
)
from tests.projects_fixtures import load


def test_task_line_uses_blocked_by_and_assignee():
    tasks = load("task_list")
    assert format_task_line(tasks[2]) == (
        "ALY-7.3 [todo] blocked by ALY-7.2 · Projection fan-out · refs AC-03"
    )
    assert format_task_line(tasks[1]).endswith("· refs AC-01 · @Bento Ferreira")


def test_group_by_status_puts_in_progress_first():
    text = group_by_status(load("task_list"))
    assert (
        text.index("in_progress (1):")
        < text.index("todo (2):")
        < text.index("done (1):")
    )


def test_task_detail_has_refs_text_files_verify_block():
    text = format_task_detail(load("task"))
    assert text.splitlines()[0] == "ALY-7.3 Projection fan-out [todo]"
    assert "spec: ALY-7 Placement projections reprocessing [in_progress]" in text
    assert "  AC-03 WHEN fan-out THE SYSTEM SHALL project." in text
    assert "  allye-api:src/modules/results/fanout.ts" in text
    assert "verify:\n```\nbun run test:unit -- fanout\n```" in text
    assert "depends on: ALY-7.2 (in_progress)" in text
    assert "blocked by: ALY-7.2 (in_progress)" in text
    assert "None" not in text


def test_start_context():
    text = format_task_start_context(load("task"))
    assert text.startswith("refs:\n  AC-03")
    assert "notes: Reuse the queue helper." in text


def test_transition_with_spec_and_epic_cascade():
    lines = format_task_transition(load("task_transition"))
    assert lines == [
        "ALY-7.4 → done",
        "Team: Development [TEMA] (11111111-1111-1111-1111-111111111111)",
        "Spec ALY-7 is now done.",
        "Epic ALY-3 is now done.",
    ]


def test_transition_reopen_and_warning():
    result = load("task_transition")
    result["transition"] = {"action": "reopen", "from": "done", "to": "in_progress"}
    result["spec_transition"] = {"key": "ALY-7", "from": "done", "to": "in_progress"}
    result["epic_transition"] = None
    result["warnings"] = {"uncovered_acs": ["AC-04"]}
    lines = format_task_transition(result, suffix="(assigned to you)")
    assert lines[0] == "ALY-7.4 → in_progress (assigned to you)"
    assert lines[2] == "Spec ALY-7 reopened → in_progress."
    assert lines[3].startswith("Warning: uncovered ACs in ALY-7: AC-04")


def test_bulk_result_crosses_temp_id_map():
    inputs = [
        {"temp_id": "t1", "title": "Add result_versions table"},
        {
            "temp_id": "t2",
            "title": "Expose reprocess endpoint",
            "depends_on_temp_ids": ["t1"],
        },
        {"temp_id": "t3", "title": "Projection fan-out"},
    ]
    text = format_bulk_result("ALY-7", load("bulk_result"), inputs)
    assert text.splitlines() == [
        "3 tasks for ALY-7 (2 created, 1 already existed)",
        "Team: Development [TEMA] (11111111-1111-1111-1111-111111111111)",
        "t1 → ALY-7.1 Add result_versions table",
        "t2 → ALY-7.2 Expose reprocess endpoint (after ALY-7.1)",
        "t3 → ALY-7.3 Projection fan-out (existing, unchanged)",
        "coverage: 1/2 AC · uncovered: AC-04 · tasks without refs: ALY-7.5",
        "Warning: uncovered ACs: AC-04 (does not block)",
        "Next: create a task for AC-04, or tasks.task_next to pick the first "
        "ready task.",
    ]


def test_bulk_result_with_uuid_temp_map_and_no_warning():
    result = load("bulk_result")
    result["temp_id_map"] = {"t1": result["created"][0]["id"]}
    result["warnings"] = {"uncovered_acs": []}
    text = format_bulk_result("ALY-7", result, [{"temp_id": "t1", "title": "X"}])
    assert "t1 → ALY-7.1 Add result_versions table" in text
    assert "Warning" not in text


# ---- ALY-16 [AC-12] / [BR-10] ----

_TEAM_LINE = "Team: Development [TEMA] (11111111-1111-1111-1111-111111111111)"


def test_task_line_with_team_prefix():
    task = load("task_list")[2]
    assert format_task_line(task, show_team=True) == (
        "[TEMA] ALY-7.3 [todo] blocked by ALY-7.2 · Projection fan-out · refs AC-03"
    )
    assert "[TEMA]" not in format_task_line(task)


def test_group_by_status_with_team_prefix():
    text = group_by_status(load("task_list"), show_team=True)
    assert "  [TEMA] ALY-7.3 [todo]" in text


def test_transition_shows_the_task_team_once():
    lines = format_task_transition(load("task_transition"))
    assert lines[1] == _TEAM_LINE
    assert lines.count(_TEAM_LINE) == 1


def test_bulk_result_shows_the_team_of_the_first_task():
    result = load("bulk_result")
    text = format_bulk_result("ALY-7", result, [])
    assert text.splitlines()[1] == _TEAM_LINE
    result["existing"], result["created"] = result["created"], []
    assert format_bulk_result("ALY-7", result, []).splitlines()[1] == _TEAM_LINE
