"""``specs`` tool: one test per action plus API guard translations."""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from allye_mcp.application.tools.specs import SpecsTool
from tests.projects_fixtures import api_error, envelope, fixture, fixture_error, load

# Retargeted (ALY-16 BR-01): project-entity calls never pass a team, so the
# client receives ``team_id=None``; ``default_team`` in make_context stands
# for the API default team, which these actions never read.
TEAM = "11111111-1111-1111-1111-111111111111"
SPEC_UUID = "66666666-6666-6666-6666-666666666666"
API_APP = "44444444-4444-4444-4444-444444444441"
LEGACY_APP = "44444444-4444-4444-4444-444444444443"
NOW = datetime(2026, 10, 1, 14, 2, tzinfo=timezone.utc)


@pytest.fixture()
def ctx(make_context, mock_api_client):
    return make_context(mock_api_client, default_team=TEAM)


@pytest.fixture()
def run(ctx):
    tool = SpecsTool(ctx, now=lambda: NOW)

    async def _run(**args):
        return await tool.execute(args, ctx)

    return _run


# ALY-16 [BR-10]: every write echoes the team of the API response.
TEAM_LINE = "Team: Development [TEMA] (11111111-1111-1111-1111-111111111111)"


def _text(result) -> str:
    return result["content"][0]["text"]


def _transition(to, *, frm="draft", action="submit", uncovered=("AC-04",), **spec):
    result = load("spec_transition")
    result["transition"] = {"action": action, "from": frm, "to": to}
    result["previous_status"] = frm
    result["spec"]["status"] = to
    result["spec"].update(spec)
    result["warnings"] = {"uncovered_acs": list(uncovered)}
    return envelope(result)


async def test_spec_list_forwards_filters(run, mock_api_client):
    mock_api_client.list_specs.return_value = fixture("spec_list", total=9)
    text = _text(
        await run(
            action="spec_list",
            project="ALY",
            epic="none",
            include_cancelled=True,
            type="bugfix",
            query="proj",
        )
    )
    mock_api_client.list_specs.assert_called_once_with(
        team_id=None,
        project_id="ALY",
        epic_id="none",
        status=None,
        include_done=True,
        include_cancelled=True,
        type="bugfix",
        owner_id=None,
        app_id=None,
        q="proj",
        limit=20,
        offset=0,
    )
    assert text.splitlines()[0] == "Specs of ALY (1 of 9)"


async def test_spec_list_without_project_spans_the_callers_teams(run, mock_api_client):
    # ALY-16 (AC-12 prep): project is optional; no team is sent.
    mock_api_client.list_specs.return_value = fixture("spec_list", total=1)
    text = _text(await run(action="spec_list"))
    kwargs = mock_api_client.list_specs.call_args.kwargs
    assert kwargs["project_id"] is None
    assert kwargs["team_id"] is None
    assert text.splitlines()[0] == "Specs (1 of 1)"


async def test_spec_list_app_filter_requires_a_project(run, mock_api_client):
    with pytest.raises(ValueError, match="project"):
        await run(action="spec_list", app="allye-legacy")
    mock_api_client.list_specs.assert_not_called()


async def test_spec_list_resolves_app_name(run, mock_api_client):
    mock_api_client.list_project_apps.return_value = fixture("apps")
    mock_api_client.list_specs.return_value = fixture("spec_list")
    await run(action="spec_list", project="ALY", app="allye-legacy")
    assert mock_api_client.list_specs.call_args.kwargs["app_id"] == LEGACY_APP


async def test_spec_list_empty_mentions_hidden_cancelled(run, mock_api_client):
    mock_api_client.list_specs.return_value = envelope([])
    text = _text(await run(action="spec_list", project="ALY"))
    assert "cancelled hidden (include_cancelled=true)" in text


async def test_spec_get_with_warning(run, mock_api_client):
    mock_api_client.get_spec.return_value = fixture("spec")
    text = _text(await run(action="spec_get", spec="ALY-7"))
    assert "Warning: uncovered ACs: AC-04" in text
    assert "(self, mcp)" in text


async def test_spec_get_version(run, mock_api_client):
    mock_api_client.get_spec_version.return_value = fixture("spec_version")
    text = _text(await run(action="spec_get", spec="ALY-7", version=2))
    mock_api_client.get_spec_version.assert_called_once_with("ALY-7", 2, team_id=None)
    assert "ALY-7 v2 (historical)" in text


async def test_spec_get_rejects_task_key(run):
    with pytest.raises(ValueError, match="spec expects a spec key like ALY-7"):
        await run(action="spec_get", spec="ALY-7.3")


async def test_spec_context(run, mock_api_client):
    mock_api_client.get_spec_context.return_value = fixture("spec_context")
    text = _text(await run(action="spec_context", spec="ALY-7", include_content=False))
    assert "## Anchors (active)" in text
    assert "Warning: uncovered ACs: AC-04" in text
    assert "## Content" not in text


async def test_spec_create_without_content_sends_empty(run, mock_api_client):
    created = load("spec")
    created.update(status="draft", current_version=1, open_items=[])
    created["warnings"] = {"uncovered_acs": []}
    mock_api_client.create_spec.return_value = envelope(created)
    text = _text(
        await run(action="spec_create", project="ALY", title="X", type="functional")
    )
    mock_api_client.create_spec.assert_called_once_with(
        {"project_id": "ALY", "title": "X", "type": "functional", "content": ""},
        team_id=None,
    )
    assert text.startswith("Spec created: ALY-7 [draft] v1")
    assert "Next: specs.spec_update spec=ALY-7" in text


async def test_spec_create_full_payload_with_open_items(run, mock_api_client):
    created = load("spec")
    created.update(
        status="draft",
        current_version=1,
        open_items=[{"type": "question", "anchor": "Q-01", "line": 3}],
    )
    mock_api_client.create_spec.return_value = envelope(created)
    mock_api_client.list_project_apps.return_value = fixture("apps")
    big = "# T\n" + "x" * 200_000
    text = _text(
        await run(
            action="spec_create",
            project="ALY",
            title="X",
            type="technical",
            content=big,
            epic="ALY-3",
            priority="high",
            tags=["results"],
            apps=["allye-api", "allye-legacy"],
        )
    )
    payload = mock_api_client.create_spec.call_args.args[0]
    assert payload["content"] == big
    assert payload["epic_id"] == "ALY-3"
    assert payload["app_ids"] == [API_APP, LEGACY_APP]
    assert payload["priority"] == "high" and payload["tags"] == ["results"]
    assert "open: Q-01 (line 3)" in text


async def test_spec_create_normalizes_flattened_markdown(run, mock_api_client):
    mock_api_client.create_spec.return_value = fixture("spec")
    await run(
        action="spec_create",
        project="ALY",
        title="X",
        type="functional",
        content="# A\\n- [AC-01] WHEN x THE SYSTEM SHALL y",
    )
    payload = mock_api_client.create_spec.call_args.args[0]
    assert payload["content"] == "# A\n- [AC-01] WHEN x THE SYSTEM SHALL y"


async def test_spec_create_archived_app_error(run, mock_api_client):
    mock_api_client.list_project_apps.return_value = fixture("apps")
    mock_api_client.create_spec.side_effect = api_error(
        "PROJECT_APP_ARCHIVED", "App 'allye-legacy' is archived.", status=422
    )
    result = await run(
        action="spec_create",
        project="ALY",
        title="X",
        type="functional",
        apps=["allye-legacy"],
    )
    assert result["isError"] is True
    assert "projects.app_unarchive" in _text(result)


async def test_spec_update_moves_loose_spec_into_epic(run, mock_api_client):
    updated = load("spec")
    updated.update(status="draft", current_version=2)
    mock_api_client.update_spec.return_value = envelope(updated)
    text = _text(await run(action="spec_update", spec="ALY-7", epic="ALY-3"))
    mock_api_client.update_spec.assert_called_once_with(
        "ALY-7", {"epic_id": "ALY-3"}, team_id=None
    )
    assert "Moved to ALY-3; both epics recalculated." in text


async def test_spec_update_detach_sends_null_epic(run, mock_api_client):
    mock_api_client.update_spec.return_value = fixture("spec")
    text = _text(await run(action="spec_update", spec="ALY-7", detach_epic=True))
    assert mock_api_client.update_spec.call_args.args[1] == {"epic_id": None}
    assert "Detached from its epic" in text


async def test_spec_update_approved_goes_back_to_review(run, mock_api_client):
    updated = load("spec")
    updated.update(status="in_review", current_version=5)
    mock_api_client.update_spec.return_value = envelope(updated)
    text = _text(
        await run(action="spec_update", spec="ALY-7", content="new", base_version=4)
    )
    assert mock_api_client.update_spec.call_args.args[1] == {
        "base_version": 4,
        "content": "new",
    }
    assert text.splitlines()[0] == "Spec ALY-7 saved as v5 [in_review]"
    assert "ask the user to approve" in text


async def test_spec_update_in_progress_amendment(run, mock_api_client):
    updated = load("spec")
    updated.update(status="in_progress", current_version=5)
    mock_api_client.update_spec.return_value = envelope(updated)
    text = _text(
        await run(
            action="spec_update",
            spec="ALY-7",
            content="new",
            change_note="Clarify AC-01",
        )
    )
    assert "Amendment recorded (highlighted); no re-approval needed." in text


async def test_spec_update_apps_by_name_with_uuid_spec(run, mock_api_client):
    mock_api_client.get_spec.return_value = fixture("spec")
    mock_api_client.list_project_apps.return_value = fixture("apps")
    mock_api_client.update_spec.return_value = fixture("spec")
    await run(action="spec_update", spec=SPEC_UUID, apps=["allye-api"])
    project = mock_api_client.list_project_apps.call_args.args[0]
    assert project == "22222222-2222-2222-2222-222222222222"
    assert mock_api_client.update_spec.call_args.args[1] == {"app_ids": [API_APP]}


@pytest.mark.parametrize(
    "code,expected",
    [
        (
            "SPEC_READ_ONLY",
            "ALY-7 is read-only (done/cancelled). Next: run specs.spec_reopen first.",
        ),
        (
            "SPEC_CHANGE_NOTE_REQUIRED",
            "ALY-7 is in_progress: editing title/content is an amendment",
        ),
    ],
)
async def test_spec_update_guards_become_hints(run, mock_api_client, code, expected):
    mock_api_client.update_spec.side_effect = api_error(code, "Rejected.", status=422)
    result = await run(action="spec_update", spec="ALY-7", content="x")
    assert result["isError"] is True
    assert expected in _text(result)


async def test_spec_submit_with_warning(run, mock_api_client):
    mock_api_client.transition_spec.return_value = fixture("spec_transition")
    text = _text(await run(action="spec_submit", spec="ALY-7"))
    mock_api_client.transition_spec.assert_called_once_with(
        "ALY-7", "submit", {}, team_id=None
    )
    assert text.splitlines()[0] == (
        "ALY-7: draft → in_review (v3). Approval needed: ask the user to approve; "
        "do not approve yourself unless asked."
    )
    assert text.splitlines()[1] == TEAM_LINE
    assert text.splitlines()[2].startswith("Warning: uncovered ACs: AC-04")


async def test_spec_submit_open_items(run, mock_api_client):
    mock_api_client.transition_spec.side_effect = fixture_error("error_spec_open_items")
    text = _text(await run(action="spec_submit", spec="ALY-7"))
    assert "Open items: Q-02 (line 12), [NEEDS CLARIFICATION] at line 41" in text
    assert "mark answered questions as `[Q-NN] (resolved) …` or remove them" in text
    assert "then spec_submit spec=ALY-7 again" in text


async def test_spec_update_draft_with_open_items_hints_resolved_convention(
    run, mock_api_client
):
    spec = load("spec")
    spec.update(
        status="draft",
        open_items=[{"type": "question", "anchor": "Q-02", "line": 12}],
    )
    mock_api_client.update_spec.return_value = envelope(spec)
    text = _text(await run(action="spec_update", spec="ALY-7", title="New"))
    assert "open: Q-02 (line 12)" in text
    assert (
        "Next: mark answered questions as `[Q-NN] (resolved) …` or remove them" in text
    )


async def test_spec_get_lists_resolved_questions(run, mock_api_client):
    spec = load("spec")
    spec["content"] += "\n- [Q-01] (resolved) Which SLA? → 5 min\n"
    mock_api_client.get_spec.return_value = envelope(spec)
    mock_api_client.list_spec_anchors.return_value = fixture("anchors")
    text = _text(await run(action="spec_get", spec="ALY-7"))
    mock_api_client.list_spec_anchors.assert_called_once_with(
        "ALY-7", include_deprecated=False, team_id=None
    )
    assert "resolved questions: Q-01" in text
    assert "open items: none" in text


async def test_spec_get_skips_anchors_without_resolved_mark(run, mock_api_client):
    mock_api_client.get_spec.return_value = fixture("spec")
    text = _text(await run(action="spec_get", spec="ALY-7"))
    mock_api_client.list_spec_anchors.assert_not_called()
    assert "resolved questions" not in text


async def test_spec_get_ignores_anchor_failure(run, mock_api_client):
    spec = load("spec")
    spec["content"] += "\n- [Q-01] (Resolved) done\n"
    mock_api_client.get_spec.return_value = envelope(spec)
    mock_api_client.list_spec_anchors.side_effect = api_error(
        "SPEC_NOT_FOUND", status=404
    )
    text = _text(await run(action="spec_get", spec="ALY-7"))
    assert text.startswith("ALY-7 ")
    assert "resolved questions" not in text


async def test_spec_anchors_marks_resolved_questions(run, mock_api_client):
    mock_api_client.list_spec_anchors.return_value = fixture("anchors")
    text = _text(await run(action="spec_anchors", spec="ALY-7", kind="Q"))
    assert "Q-01  (resolved) Which SLA? → 5 min (resolved)" in text


def test_description_explains_resolved_convention():
    from allye_mcp.application.tools.specs import SPECS_DESCRIPTION

    assert "`[Q-NN] (resolved) <question> → <answer>`" in SPECS_DESCRIPTION


async def test_spec_back_to_draft(run, mock_api_client):
    mock_api_client.transition_spec.return_value = _transition(
        "draft", frm="in_review", action="back-to-draft", uncovered=()
    )
    text = _text(
        await run(action="spec_back_to_draft", spec="ALY-7", reason="needs rework")
    )
    assert text.splitlines() == [
        "ALY-7: in_review → draft",
        TEAM_LINE,
        "Next: edit with spec_update, then specs.spec_submit spec=ALY-7",
    ]
    assert mock_api_client.transition_spec.call_args.args[1:3] == (
        "back-to-draft",
        {"reason": "needs rework"},
    )


async def test_spec_approve_requires_user_request(run, mock_api_client):
    with pytest.raises(ValueError, match="ONLY when the user explicitly asked"):
        await run(action="spec_approve", spec="ALY-7")
    mock_api_client.transition_spec.assert_not_called()


async def test_spec_approve_records_self_approval(run, mock_api_client):
    result = load("spec_transition")
    result["spec"].update(status="approved", current_version=3)
    result["transition"] = {"action": "approve", "from": "in_review", "to": "approved"}
    result["previous_status"] = "in_review"
    result["approval"] = {
        "id": "x",
        "user": {"id": "u", "name": "Bento"},
        "version": 3,
        "is_current_version": True,
        "comment": "LGTM",
        "source": "mcp",
        "self_approval": True,
        "created_at": "2026-10-01T14:02:00.000Z",
    }
    mock_api_client.transition_spec.return_value = envelope(result)
    text = _text(
        await run(
            action="spec_approve",
            spec="ALY-7",
            user_requested=True,
            comment="LGTM",
            version=3,
        )
    )
    mock_api_client.transition_spec.assert_called_once_with(
        "ALY-7", "approve", {"comment": "LGTM", "version": 3}, team_id=None
    )
    assert text.splitlines()[:3] == [
        "Approval recorded on ALY-7 v3 (self-approval, source: mcp).",
        TEAM_LINE,
        "ALY-7: in_review → approved",
    ]
    assert "Warning: uncovered ACs: AC-04" in text


async def test_spec_approve_outside_review(run, mock_api_client):
    mock_api_client.transition_spec.side_effect = api_error(
        "SPEC_INVALID_TRANSITION",
        "Spec ALY-7 is draft.",
        details={
            "from": "draft",
            "action": "approve",
            "allowed_actions": ["submit", "cancel"],
        },
    )
    text = _text(await run(action="spec_approve", spec="ALY-7", user_requested=True))
    assert "spec_approve is not allowed from draft." in text
    assert "Allowed from draft: spec_submit, spec_cancel." in text


async def test_spec_remove_approval(run, mock_api_client):
    mock_api_client.transition_spec.return_value = _transition(
        "in_review", frm="approved", action="remove-approval", uncovered=()
    )
    text = _text(await run(action="spec_remove_approval", spec="ALY-7"))
    assert text == (
        f"Your approval was removed.\n{TEAM_LINE}\nALY-7: approved → in_review"
    )
    # Other approvals left (or in_progress): the status does not change.
    mock_api_client.transition_spec.return_value = _transition(
        "in_progress", frm="in_progress", action="remove-approval", uncovered=()
    )
    text = _text(await run(action="spec_remove_approval", spec="ALY-7"))
    assert text.endswith("ALY-7: status unchanged (in_progress)")
    mock_api_client.transition_spec.side_effect = api_error(
        "SPEC_APPROVAL_NOT_FOUND", "No approval."
    )
    text = _text(await run(action="spec_remove_approval", spec="ALY-7"))
    assert "only removes your own approval" in text


async def test_spec_cancel(run, mock_api_client):
    mock_api_client.transition_spec.return_value = _transition(
        "cancelled", action="cancel", uncovered=()
    )
    text = _text(await run(action="spec_cancel", spec="ALY-7", reason="dropped"))
    lines = text.splitlines()
    assert lines[0] == "ALY-7: draft → cancelled"
    assert lines[1] == TEAM_LINE
    assert lines[2] == "Its tasks are not cancelled automatically."
    assert lines[3].startswith("Next: tasks.task_list spec=ALY-7")
    assert "specs.spec_reopen spec=ALY-7" in lines[3]
    assert mock_api_client.transition_spec.call_args.args[2] == {"reason": "dropped"}


@pytest.mark.parametrize(
    "frm,to,expected",
    [
        ("cancelled", "draft", "ALY-7: cancelled → draft (back to the start"),
        ("done", "in_progress", "ALY-7: done → in_progress"),
    ],
)
async def test_spec_reopen(run, mock_api_client, frm, to, expected):
    mock_api_client.transition_spec.return_value = _transition(
        to, frm=frm, action="reopen", uncovered=()
    )
    assert _text(await run(action="spec_reopen", spec="ALY-7")).startswith(expected)


async def test_spec_versions(run, mock_api_client):
    mock_api_client.list_spec_versions.return_value = fixture("spec_versions")
    text = _text(await run(action="spec_versions", spec="ALY-7", limit=5))
    mock_api_client.list_spec_versions.assert_called_once_with("ALY-7", team_id=None)
    assert "v4 (current)" in text
    text = _text(await run(action="spec_versions", spec="ALY-7", limit=2))
    assert "v3" in text and "v2" not in text


async def test_spec_diff_default_range(run, mock_api_client):
    mock_api_client.get_spec.return_value = fixture("spec")
    mock_api_client.diff_spec_versions.return_value = fixture("spec_diff")
    text = _text(await run(action="spec_diff", spec="ALY-7"))
    mock_api_client.diff_spec_versions.assert_called_once_with(
        "ALY-7", 3, 4, team_id=None
    )
    assert "```diff" in text


async def test_spec_diff_explicit_and_v1(run, mock_api_client):
    mock_api_client.diff_spec_versions.return_value = fixture("spec_diff")
    await run(action="spec_diff", spec="ALY-7", to_version=3)
    mock_api_client.diff_spec_versions.assert_called_once_with(
        "ALY-7", 2, 3, team_id=None
    )
    mock_api_client.get_spec.return_value = envelope(
        {"key": "ALY-7", "current_version": 1}
    )
    text = _text(await run(action="spec_diff", spec="ALY-7"))
    assert text == "ALY-7 has only v1; nothing to diff."


async def test_spec_anchors(run, mock_api_client):
    mock_api_client.list_spec_anchors.return_value = fixture("anchors")
    text = _text(
        await run(
            action="spec_anchors", spec="ALY-7", kind="AC", include_deprecated=True
        )
    )
    mock_api_client.list_spec_anchors.assert_called_once_with(
        "ALY-7", include_deprecated=True, team_id=None
    )
    assert "BR-01" not in text and "AC-02" in text


async def test_spec_coverage(run, mock_api_client):
    mock_api_client.get_spec_coverage.return_value = fixture("coverage")
    text = _text(await run(action="spec_coverage", spec="ALY-7"))
    assert 'Next: tasks.task_create spec=ALY-7 refs=["AC-04"]' in text


async def test_spec_dependencies(run, mock_api_client):
    mock_api_client.add_spec_dependency.return_value = fixture("spec_dependencies")
    text = _text(
        await run(action="spec_dependency_add", spec="ALY-7", depends_on="ALY-5")
    )
    assert text == "ALY-7 now depends on ALY-5 Results versioning [done]"
    mock_api_client.remove_spec_dependency.return_value = envelope(
        {"depends_on": [], "consumers": []}
    )
    text = _text(
        await run(action="spec_dependency_remove", spec="ALY-7", depends_on="ALY-5")
    )
    mock_api_client.remove_spec_dependency.assert_called_once_with(
        "ALY-7", "ALY-5", team_id=None
    )
    assert text.startswith("Dependency removed: ALY-7 no longer depends on ALY-5")
    mock_api_client.add_spec_dependency.side_effect = fixture_error(
        "error_dependency_cycle"
    )
    text = _text(
        await run(action="spec_dependency_add", spec="ALY-7", depends_on="ALY-5")
    )
    assert text.count("ALY-7.2 → ALY-7.3 → ALY-7.2") == 1


async def test_spec_stale(run, mock_api_client):
    fresh = load("spec_list")[0]
    older = {**fresh, "key": "ALY-8", "last_activity_at": "2026-09-01T14:02:00.000Z"}
    mock_api_client.list_specs.return_value = envelope([fresh, older])
    text = _text(await run(action="spec_stale", project="ALY", days=10))
    mock_api_client.list_specs.assert_called_once_with(
        team_id=None, project_id="ALY", stale_days=10, limit=20
    )
    lines = text.splitlines()
    assert lines[1].startswith("ALY-8") and "idle 30d" in lines[1]
    assert lines[2].startswith("ALY-7") and "idle 12d" in lines[2]


async def test_spec_stale_empty(run, mock_api_client):
    mock_api_client.list_specs.return_value = envelope([])
    assert "No stale specs" in _text(await run(action="spec_stale", project="ALY"))


async def test_spec_stale_without_project_spans_tenant(run, mock_api_client):
    mock_api_client.list_specs.return_value = envelope([])
    text = _text(await run(action="spec_stale"))
    mock_api_client.list_specs.assert_called_once_with(
        team_id=None, project_id=None, stale_days=7, limit=20
    )
    assert text.startswith("No stale specs in any project")


async def test_spec_diff_inverted_range_is_allowed(run, mock_api_client):
    diff = load("spec_diff")
    diff.update(
        {
            "from": 4,
            "to": 3,
            "title_changed": True,
            "title": {"from": "New title", "to": "Old title"},
        }
    )
    mock_api_client.diff_spec_versions.return_value = envelope(diff)
    text = _text(
        await run(action="spec_diff", spec="ALY-7", from_version=4, to_version=3)
    )
    mock_api_client.diff_spec_versions.assert_called_once_with(
        "ALY-7", 4, 3, team_id=None
    )
    assert 'title: "New title" → "Old title"' in text
    same = _text(
        await run(action="spec_diff", spec="ALY-7", from_version=3, to_version=3)
    )
    assert same.startswith("Nothing to diff")


async def test_spec_reopen_sends_reason(run, mock_api_client):
    mock_api_client.transition_spec.return_value = _transition(
        "draft", frm="cancelled", action="reopen", uncovered=()
    )
    await run(action="spec_reopen", spec="ALY-7", reason="back on the roadmap")
    assert mock_api_client.transition_spec.call_args.args[1:3] == (
        "reopen",
        {"reason": "back on the roadmap"},
    )


async def test_spec_list_accepts_owner_me(run, mock_api_client):
    mock_api_client.list_specs.return_value = fixture("spec_list")
    await run(action="spec_list", project="ALY", owner_id="me")
    assert mock_api_client.list_specs.call_args.kwargs["owner_id"] == "me"


# ---- ALY-16 [AC-12]: lists without a project filter show the team prefix ----


async def test_ac12_spec_list_without_project_shows_each_team_prefix(
    run, mock_api_client
):
    mock_api_client.list_specs.return_value = fixture("spec_list", total=1)
    lines = _text(await run(action="spec_list")).splitlines()
    assert lines[1].startswith("[TEMA] ALY-7 [approved]")


async def test_ac12_spec_list_with_project_is_unchanged(run, mock_api_client):
    mock_api_client.list_specs.return_value = fixture("spec_list", total=1)
    lines = _text(await run(action="spec_list", project="ALY")).splitlines()
    assert lines[1].startswith("ALY-7 [approved]")


async def test_ac12_spec_stale_without_project_shows_the_team_prefix(
    run, mock_api_client
):
    mock_api_client.list_specs.return_value = fixture("spec_list", total=1)
    with_project = _text(await run(action="spec_stale", project="ALY"))
    without = _text(await run(action="spec_stale"))
    assert "[TEMA]" not in with_project
    assert "\n[TEMA] ALY-7 · " in without


# spec_validate ---------------------------------------------------------

_VALIDATE_ALLOWED_CALLS = {"validate_spec", "list_project_apps"}


def _report(**overrides):
    report = {
        "valid": True,
        "errors": [],
        "warnings": [],
        "anchors": [],
        "open_items": [],
        "submit_ready": True,
        "task_refs": [],
    }
    report.update(overrides)
    return envelope(report)


async def test_spec_validate_posts_once_with_create_mapping(run, mock_api_client):
    mock_api_client.reset_mock()
    mock_api_client.list_project_apps.return_value = fixture("apps")
    mock_api_client.validate_spec.return_value = _report()
    result = await run(
        action="spec_validate",
        project="ALY",
        content="# A\\n- [AC-01] WHEN x THE SYSTEM SHALL y",
        title="X",
        type="technical",
        epic="ALY-3",
        apps=["allye-api", "allye-legacy"],
    )
    assert "isError" not in result or result["isError"] is False
    mock_api_client.validate_spec.assert_called_once()
    payload = mock_api_client.validate_spec.call_args.args[0]
    # [BR-01]: a project-entity route never carries a team.
    assert mock_api_client.validate_spec.call_args.kwargs == {"team_id": None}
    # [AC-18]: a read, so no team line.
    assert "Team:" not in _text(result)
    assert payload == {
        "project_id": "ALY",
        "content": "# A\n- [AC-01] WHEN x THE SYSTEM SHALL y",
        "title": "X",
        "type": "technical",
        "epic_id": "ALY-3",
        "app_ids": [API_APP, LEGACY_APP],
    }
    called = {c[0] for c in mock_api_client.mock_calls}
    assert called <= _VALIDATE_ALLOWED_CALLS, called - _VALIDATE_ALLOWED_CALLS
    assert mock_api_client.validate_spec.call_count == 1


async def test_spec_validate_minimal_payload_omits_optional_fields(
    run, mock_api_client
):
    mock_api_client.validate_spec.return_value = _report()
    await run(action="spec_validate", project="ALY", content="")
    mock_api_client.validate_spec.assert_called_once_with(
        {"project_id": "ALY", "content": ""}, team_id=None
    )
    mock_api_client.list_project_apps.assert_not_called()


async def test_spec_validate_reduces_tasks_to_title_refs_temp_id(run, mock_api_client):
    mock_api_client.validate_spec.return_value = _report()
    await run(
        action="spec_validate",
        project="ALY",
        content="x",
        tasks=[
            {
                "temp_id": "t1",
                "title": "First",
                "refs": ["AC-01"],
                "files": ["a.py"],
                "verify": "pytest",
                "notes": "n",
                "depends_on_temp_ids": ["t0"],
            },
            {"title": "Second", "verify": "pytest"},
        ],
    )
    payload = mock_api_client.validate_spec.call_args.args[0]
    assert payload["tasks"] == [
        {"temp_id": "t1", "title": "First", "refs": ["AC-01"]},
        {"title": "Second", "refs": []},
    ]
    assert "temp_id" not in payload["tasks"][1]


async def test_spec_validate_rejects_fifty_one_tasks_without_calls(
    run, mock_api_client
):
    mock_api_client.reset_mock()
    with pytest.raises(ValueError, match="Invalid arguments for spec_validate"):
        await run(
            action="spec_validate",
            project="ALY",
            content="x",
            tasks=[{"title": f"T{i}"} for i in range(51)],
        )
    assert mock_api_client.mock_calls == []


async def test_spec_validate_invalid_report_is_not_a_tool_error(run, mock_api_client):
    mock_api_client.validate_spec.return_value = _report(
        valid=False,
        submit_ready=False,
        errors=[
            {
                "code": "SPEC_DUPLICATE_ANCHOR",
                "scope": "create",
                "message": "Duplicate anchors.",
                "anchors": ["AC-01", "BR-02"],
            },
            {
                "code": "TASK_INVALID_REFS",
                "scope": "create",
                "message": "Tasks reference unknown anchors.",
                "unknown": ["AC-09", "AC-10"],
                "deprecated": ["BR-07"],
                "valid": ["AC-01"],
                "items": [
                    {
                        "index": 0,
                        "temp_id": "t1",
                        "unknown": ["AC-09"],
                        "deprecated": ["BR-07"],
                    },
                    {"index": 1, "unknown": ["AC-10"], "deprecated": []},
                ],
            },
            {
                "code": "PROJECT_ARCHIVED",
                "scope": "create",
                "message": "Project ALY is archived.",
            },
        ],
    )
    result = await run(action="spec_validate", project="ALY", content="x")
    assert result.get("isError") is not True
    text = _text(result)
    assert text.splitlines()[0] == "Verdict: valid=false, submit_ready=false"
    assert "SPEC_DUPLICATE_ANCHOR" in text and "AC-01, BR-02" in text
    assert "TASK_INVALID_REFS" in text
    assert "t1: unknown AC-09; deprecated BR-07" in text
    assert "#1: unknown AC-10" in text
    assert "PROJECT_ARCHIVED: Project ALY is archived." in text


async def test_spec_validate_report_sections_warnings_and_counts(run, mock_api_client):
    content = "# Secret body\n- [AC-01] WHEN x THE SYSTEM SHALL y\n[Q-01] why?"
    mock_api_client.validate_spec.return_value = _report(
        valid=True,
        submit_ready=False,
        errors=[
            {
                "code": "SPEC_DUPLICATE_ANCHOR",
                "scope": "create",
                "message": "Duplicate anchors.",
                "anchors": ["AC-01"],
            },
            {
                "code": "SPEC_HAS_OPEN_ITEMS",
                "scope": "submit",
                "message": "Spec has open items.",
                "open_items": [{"type": "question", "anchor": "Q-01", "line": 3}],
            },
        ],
        warnings=[
            {
                "code": "SPEC_MALFORMED_ANCHOR",
                "message": "Looks like an anchor: [AC-1]",
                "line": 4,
            }
        ],
        anchors=[
            {"id": "AC-01", "kind": "AC"},
            {"id": "AC-02", "kind": "AC"},
            {"id": "BR-01", "kind": "BR"},
            {"id": "Q-01", "kind": "Q"},
        ],
        open_items=[{"type": "question", "anchor": "Q-01", "line": 3}],
    )
    text = _text(await run(action="spec_validate", project="ALY", content=content))
    lines = text.splitlines()
    assert lines[0] == "Verdict: valid=true, submit_ready=false"
    create_at = lines.index("Create errors (1):")
    submit_at = lines.index("Submit readiness (1):")
    assert create_at < submit_at
    assert "SPEC_HAS_OPEN_ITEMS" not in "\n".join(lines[create_at:submit_at])
    assert "SPEC_DUPLICATE_ANCHOR" not in "\n".join(lines[submit_at:])
    assert "open items: Q-01 (line 3)" in lines[submit_at:]
    assert "- SPEC_MALFORMED_ANCHOR line 4: Looks like an anchor: [AC-1]" in lines
    assert lines[-1] == "Anchors (4): BR 1, AC 2, Q 1"
    assert "Secret body" not in text and "why?" not in text


async def test_spec_validate_tolerates_partial_report(run, mock_api_client):
    mock_api_client.validate_spec.return_value = envelope(
        {"valid": False, "errors": [{"code": "EPIC_CANCELLED", "message": "Gone."}]}
    )
    text = _text(await run(action="spec_validate", project="ALY", content="x"))
    assert text.splitlines()[0] == "Verdict: valid=false, submit_ready=false"
    assert "EPIC_CANCELLED: Gone." in text
    assert "Anchors: none" in text


async def test_spec_validate_invalid_refs_without_items_uses_top_level(
    run, mock_api_client
):
    mock_api_client.validate_spec.return_value = _report(
        valid=False,
        errors=[
            {
                "code": "TASK_INVALID_REFS",
                "scope": "create",
                "message": "Tasks reference unknown anchors.",
                "unknown": ["AC-09"],
                "deprecated": ["BR-01"],
            }
        ],
    )
    text = _text(await run(action="spec_validate", project="ALY", content="x"))
    lines = text.splitlines()
    head = lines.index("- TASK_INVALID_REFS: Tasks reference unknown anchors.")
    assert lines[head + 1] == "  unknown AC-09; deprecated BR-01"


async def test_spec_validate_survives_hostile_report_shapes(run, mock_api_client):
    mock_api_client.validate_spec.return_value = _report(
        valid=False,
        submit_ready=False,
        errors=[
            {
                "code": "SPEC_DUPLICATE_ANCHOR",
                "scope": "create",
                "anchors": "AC-01",
            },
            {"code": "SPEC_DUPLICATE_ANCHOR", "scope": "create", "anchors": 3},
            {
                "code": "TASK_INVALID_REFS",
                "scope": "create",
                "items": [{"temp_id": "t1", "unknown": "AC-99", "deprecated": 5}],
            },
            {"code": "TASK_INVALID_REFS", "scope": "create", "unknown": 7},
            {"code": "TASK_INVALID_REFS", "scope": "create", "items": 4},
        ],
        warnings=1,
        anchors=9,
        open_items=2,
    )
    result = await run(action="spec_validate", project="ALY", content="x")
    assert result.get("isError") is not True
    text = _text(result)
    assert text.splitlines()[0] == "Verdict: valid=false, submit_ready=false"
    assert "A, C, -" not in text and "A, C" not in text
    assert "anchors: AC-01" in text
    assert text.count("AC-99") == 1
    assert "t1: unknown AC-99" in text
    assert "Anchors: none" in text

    for field in ("errors", "warnings", "anchors", "open_items"):
        mock_api_client.validate_spec.return_value = _report(**{field: 5})
        scalar = await run(action="spec_validate", project="ALY", content="x")
        assert scalar.get("isError") is not True


@pytest.mark.parametrize(
    "error",
    [
        api_error("PROJECT_NOT_FOUND", "Project not found.", status=404),
        api_error(
            "MISSING_PERMISSION",
            "Insufficient permissions: requires projects:select",
            status=403,
            details={"required": ["projects:select"]},
        ),
    ],
)
async def test_spec_validate_api_errors_match_spec_list(run, mock_api_client, error):
    mock_api_client.validate_spec.side_effect = error
    mock_api_client.list_specs.side_effect = error
    validate = await run(action="spec_validate", project="ALY", content="x")
    listed = await run(action="spec_list", project="ALY")
    assert validate["isError"] is True
    assert _text(validate) == _text(listed)


async def test_spec_validate_reraises_mcp_forbidden(run, mock_api_client):
    from allye_mcp.infrastructure.auth.errors import McpHttpError

    mock_api_client.validate_spec.side_effect = McpHttpError(
        403, "MCP_FORBIDDEN", "nope"
    )
    with pytest.raises(McpHttpError):
        await run(action="spec_validate", project="ALY", content="x")
