"""Spec formatters: detail, context (§4), versions, diff, anchors, coverage."""

from __future__ import annotations

from datetime import datetime, timezone

from allye_mcp.application.formatters.specs import (
    format_anchors,
    format_coverage,
    format_diff,
    format_open_items,
    format_spec_context,
    format_spec_detail,
    format_spec_line,
    format_spec_version,
    format_stale_line,
    format_versions,
    format_warnings,
    resolved_questions,
)
from tests.projects_fixtures import load


def test_warning_line_only_when_uncovered():
    assert format_warnings({"uncovered_acs": []}) is None
    assert format_warnings(None) is None
    assert format_warnings({"uncovered_acs": ["AC-03", "AC-05"]}) == (
        "Warning: uncovered ACs: AC-03, AC-05 "
        "(does not block; create tasks with refs, see tasks.task_create)"
    )
    assert format_warnings({"uncovered_acs": ["AC-04"]}, scope="ALY-7").startswith(
        "Warning: uncovered ACs in ALY-7: AC-04"
    )


def test_open_items():
    assert format_open_items([]) == "none"
    assert (
        format_open_items(
            [
                {"type": "question", "anchor": "Q-02", "line": 3},
                {"type": "needs_clarification", "line": 41},
            ]
        )
        == "Q-02 (line 3), [NEEDS CLARIFICATION] at line 41"
    )
    # API #19: needs_clarification items carry the marker.
    assert (
        format_open_items(
            [
                {
                    "type": "needs_clarification",
                    "marker": "[NEEDS CLARIFICATION]",
                    "line": 9,
                }
            ]
        )
        == "[NEEDS CLARIFICATION] at line 9"
    )


def test_resolved_questions_ignore_deprecated_and_missing_flag():
    anchors = [
        {"anchor": "Q-01", "kind": "Q", "resolved": True},
        {"anchor": "Q-02", "kind": "Q", "resolved": False},
        {"anchor": "Q-03", "kind": "Q"},
        {"anchor": "Q-04", "kind": "Q", "resolved": True, "deprecated": True},
    ]
    assert resolved_questions(anchors) == ["Q-01"]


def test_spec_line():
    assert format_spec_line(load("spec_list")[0]) == (
        "ALY-7 [approved] functional high · Placement projections reprocessing · "
        "epic ALY-3 · owner Bento Ferreira · v4 · 1 approval"
    )


def test_spec_detail_marks_self_approval_archived_apps_and_warning():
    text = format_spec_detail(load("spec"))
    lines = text.splitlines()
    assert lines[0] == "ALY-7 Placement projections reprocessing [approved] v4"
    assert "type: functional · priority high · owner Bento Ferreira" in text
    assert "approvals: v4: 1 · Bento Ferreira (self, mcp)" in text
    assert "apps: allye-api, allye-legacy [archived]" in text
    assert "epic: ALY-3 Results pipeline" in text
    assert "depends on: ALY-5 Results versioning [done]" in text
    assert "open items: none" in text
    assert "tasks: 2/5 done" in text
    assert "Warning: uncovered ACs: AC-04" in text
    assert "## Content (v4)" in text
    assert "None" not in text
    assert "## Content" not in format_spec_detail(load("spec"), include_content=False)


def test_spec_detail_without_warning():
    spec = load("spec")
    spec["warnings"] = {"uncovered_acs": []}
    assert "Warning" not in format_spec_detail(spec)


def test_spec_version():
    text = format_spec_version("ALY-7", load("spec_version"))
    assert text.splitlines()[0].startswith("ALY-7 v2 (historical)")
    assert "change note: Deprecate AC-02" in text
    assert "# Old content" in text


def test_context_sections_in_order():
    text = format_spec_context(load("spec_context"))
    order = [
        "ALY-7 Placement projections reprocessing [approved] v4",
        "type: functional · priority: high · owner: Bento Ferreira · "
        "approvals v4: 1 (Bento Ferreira, self)",
        "project: ALY Allye · epic: ALY-3 Results pipeline [in_progress]",
        "apps: allye-api (github.com/allye/allye-api @ develop) · allye-legacy [archived]",
        "depends on: ALY-5 Results versioning [done]",
        "consumed by: none",
        "open items: none",
        "coverage: 1/2 AC · uncovered: AC-04 · tasks without refs: ALY-7.5",
        'Warning: uncovered ACs: AC-04 (does not block; create a task with refs ["AC-04"])',
        "## Epic ALY-3: Results pipeline",
        "## Anchors (active)",
        "## Tasks (1/4 done, 1 cancelled hidden)",
        "## Next",
        "## Content (v4)",
    ]
    positions = [text.index(item) for item in order]
    assert positions == sorted(positions)
    assert "AC-04 WHEN the projection fails THE SYSTEM SHALL retry. → (no task)" in text
    assert "Q-01 (resolved) Which SLA? → 5 min (resolved) → (no task)" in text
    assert "open items: none\nresolved questions: Q-01\n" in text
    # SpecContext.anchors carries only non-deprecated anchors.
    assert "AC-02" not in text.split("## Anchors (active)")[1].split("## Tasks")[0]
    assert "ALY-7.3 [todo, blocked by ALY-7.2] Projection fan-out · refs AC-03" in text
    assert (
        "ALY-7.2 [in_progress @Bento Ferreira] Reprocess endpoint · refs AC-01" in text
    )
    assert "  verify: bun run test:unit -- results" in text
    assert "ALY-7.5" not in text.split("## Tasks")[1].split("## Next")[0]
    assert "ready to start: ALY-7.4 (tasks.task_start task=ALY-7.4)" in text
    assert (
        'uncovered AC-04 → create a task with refs ["AC-04"] (tasks.task_create)'
        in text
    )


def test_context_without_content_and_done_tasks():
    text = format_spec_context(
        load("spec_context"), include_content=False, include_done_tasks=False
    )
    assert "## Content" not in text
    assert "ALY-7.1 [done]" not in text


def test_context_truncates_long_epic_description():
    context = load("spec_context")
    context["epic"]["description"] = "x" * 2000
    text = format_spec_context(context)
    assert "… (truncated, see epics.epic_get)" in text
    assert "x" * 1501 not in text


def test_context_spec_not_approved_has_no_ready_tasks():
    context = load("spec_context")
    context["spec"]["status"] = "in_review"
    text = format_spec_context(context)
    assert "ready to start" not in text
    assert "spec is in_review: tasks can start only after approval" in text


def test_versions_mark_current():
    text = format_versions("ALY-7", load("spec_versions"))
    lines = text.splitlines()
    assert lines[1].startswith("v4 (current) · 2026-09-24 10:00 UTC · Bento Ferreira")
    assert '"Add retry AC"' in lines[1]
    assert lines[-1].startswith("v1 ·")


def test_diff_block_and_anchor_changes():
    text = format_diff("ALY-7", load("spec_diff"))
    assert text.splitlines()[0] == "ALY-7 v3 → v4"
    assert "```diff\n@@ -5,2 +5,3 @@\n ## Acceptance criteria\n-- [AC-02]" in text
    assert "+- [AC-04] WHEN" in text
    assert "anchors added: AC-04" in text
    assert "anchors removed (deprecated): AC-02" in text


def test_diff_truncation():
    text = format_diff("ALY-7", load("spec_diff"), max_lines=2)
    assert "Warning: diff truncated (3 more lines)" in text


def test_anchors_grouped_and_filtered():
    text = format_anchors("ALY-7", load("anchors"))
    assert text.index("BR:") < text.index("AC:") < text.index("D:")
    assert "  AC-02  WHEN old THE SYSTEM SHALL drop. (deprecated) → ALY-7.3" in text
    only_d = format_anchors("ALY-7", load("anchors"), kind="D")
    assert "AC-01" not in only_d and "D-01" in only_d
    assert format_anchors("ALY-7", [], kind="Q") == "ALY-7: no anchors of kind Q."


def test_anchors_show_resolved_questions():
    text = format_anchors("ALY-7", load("anchors"), kind="Q")
    assert "  Q-01  (resolved) Which SLA? → 5 min (resolved)" in text
    assert "  Q-02  Retry limit?" in text and "Retry limit? (" not in text


def test_coverage():
    text = format_coverage("ALY-7", load("coverage"))
    assert text.splitlines()[0] == (
        "ALY-7 coverage: 1/2 AC · uncovered: AC-04 · tasks without refs: ALY-7.5"
    )
    assert "uncovered AC-04 WHEN the projection fails" in text
    assert "deprecated ref: ALY-7.3 → AC-02" in text
    assert text.endswith('Next: tasks.task_create spec=ALY-7 refs=["AC-04"]')


def test_stale_line():
    now = datetime(2026, 10, 1, 14, 2, tzinfo=timezone.utc)
    spec = load("spec_list")[0]
    assert format_stale_line(spec, now) == (
        "ALY-7 · Placement projections reprocessing · approved · idle 12d · "
        "tasks 2/5 done"
    )


# ---- ALY-16 [AC-12]: lists without a project filter show the team prefix ----


def test_spec_line_with_team_prefix():
    spec = load("spec_list")[0]
    assert format_spec_line(spec, show_team=True) == (
        "[TEMA] ALY-7 [approved] functional high · Placement projections "
        "reprocessing · epic ALY-3 · owner Bento Ferreira · v4 · 1 approval"
    )
    # Without a team on the item there is nothing to show.
    spec.pop("team")
    assert format_spec_line(spec, show_team=True) == format_spec_line(spec)


def test_stale_line_with_team_prefix():
    now = datetime(2026, 10, 1, 14, 2, tzinfo=timezone.utc)
    spec = load("spec_list")[0]
    assert format_stale_line(spec, now, show_team=True).startswith("[TEMA] ALY-7 · ")
