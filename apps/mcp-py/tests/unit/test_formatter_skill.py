# SPDX-License-Identifier: Elastic-2.0
"""Tests for skill formatters — pure functions, no mocks needed."""

from allye_mcp.application.formatters.skill import (
    _format_skill_decision,
    _format_skill_grant,
    _format_skill_submission,
    _export_skill_format,
    _export_skills_merged_format,
    _format_skill,
    _format_skill_resolution,
    _format_skill_lifecycle,
    _format_skill_release,
    _render_export_content,
)

# ---------------------------------------------------------------------------
# _format_skill_grant
# ---------------------------------------------------------------------------


def test_formats_editor_grant_role_action_container_and_audit_code():
    out = _format_skill_grant(
        {
            "id": "grant-1",
            "skill_id": "skill-1",
            "user_id": "user-1",
            "role": "editor",
            "elevated_action": "skills:manage",
            "granted_by": "manager-1",
            "created_at": "2026-09-01T00:00:00Z",
            "revoked_by": "manager-2",
            "revoked_at": "2026-09-02T00:00:00Z",
            "code": "SKILL_GOVERNANCE_DENIED",
        }
    )
    assert "Subject: user-1" in out
    assert "Container: skill-1" in out
    assert "Role: editor" in out
    assert "Elevated action: skills:manage" in out
    assert "Authorization code: SKILL_GOVERNANCE_DENIED" in out


# ---------------------------------------------------------------------------
# _format_skill_submission
# ---------------------------------------------------------------------------


def test_formats_submission_with_shared_lifecycle_and_release_identity():
    out = _format_skill_submission(
        {
            "submission_id": "submission-1",
            "skill_id": "skill-1",
            "revision_id": "revision-1",
            "version": "2.0.0",
            "author_id": "author-1",
            "submitter_id": "submitter-1",
            "owner_id": "team-1",
            "tenant_id": "tenant-1",
            "team_id": "team-1",
            "scope": "team",
            "status": "pending",
            "content_digest": "sha256:digest",
            "submitted_at": "2026-08-20T10:00:00Z",
        }
    )
    assert "Submission: submission-1" in out
    assert "Scope: team" in out
    assert "Lifecycle: in_review" in out
    assert "Submission status: pending" in out
    assert "Revision: revision-1" in out
    assert "Release: 2.0.0" in out
    assert "Owner: team-1" in out
    assert "Author: author-1" in out
    assert "marketplace" not in out.lower()


# ---------------------------------------------------------------------------
# _format_skill_decision
# ---------------------------------------------------------------------------


def test_formats_approved_decision_with_full_audit_and_release_identity():
    out = _format_skill_decision(
        {
            "submission_id": "submission-1",
            "skill_id": "skill-1",
            "revision_id": "revision-1",
            "submission": {"scope": "team", "status": "approved"},
            "author_id": "author-1",
            "decider_id": "decider-1",
            "decided_at": "2026-08-21T10:00:00Z",
            "decision": "approve",
            "result": "approved",
            "comment": "Looks good",
            "release_id": "revision-1",
            "version": "2.1.0",
            "published_at": "2026-08-21T10:00:00Z",
            "release": {
                "release_id": "revision-1",
                "version": "2.1.0",
                "published_at": "2026-08-21T10:00:00Z",
            },
        },
        header="✅ Submission approved",
    )
    assert "✅ Submission approved" in out
    assert "Submission: submission-1" in out
    assert "Skill: skill-1" in out
    assert "Scope: team" in out
    assert "Result: approved" in out
    assert "Decision: approve" in out
    assert "Author: author-1" in out
    assert "Decided by: decider-1" in out
    assert "Decided:" in out
    assert "Comment: Looks good" in out
    assert "Revision: revision-1" in out
    assert "Release: 2.1.0 (revision-1)" in out
    assert "marketplace" not in out.lower()


def test_formats_rejected_decision_with_reason_and_null_release():
    out = _format_skill_decision(
        {
            "submission_id": "submission-2",
            "skill_id": "skill-1",
            "revision_id": "revision-2",
            "submission": {"scope": "organization", "status": "rejected"},
            "author_id": "author-1",
            "decider_id": "decider-9",
            "decided_at": "2026-08-22T09:30:00Z",
            "decision": "reject",
            "result": "rejected",
            "comment": "Missing security guidance",
            "release_id": None,
            "version": "2.0.0",
            "published_at": None,
            "release": None,
        },
        header="🚫 Submission rejected",
    )
    assert "🚫 Submission rejected" in out
    assert "Result: rejected" in out
    assert "Decision: reject" in out
    assert "Scope: organization" in out
    assert "Comment: Missing security guidance" in out
    assert "Release: not released" in out
    assert "Published" not in out


# ---------------------------------------------------------------------------
# _format_skill
# ---------------------------------------------------------------------------
class TestFormatSkill:
    def test_basic_skill(self):
        skill = {
            "name": "Code Review",
            "id": "sk-1",
            "scope": "team",
            "version": "2.0",
        }
        out = _format_skill(skill)
        assert "👥 **Code Review**" in out
        assert "ID: sk-1" in out
        assert "Scope: team" in out
        assert "Version: 2.0" in out

    def test_scope_emojis(self):
        for scope, emoji in [
            ("personal", "👤"),
            ("team", "👥"),
            ("organization", "🏢"),
        ]:
            out = _format_skill({"name": "S", "scope": scope})
            assert emoji in out

    def test_unknown_scope_emoji(self):
        out = _format_skill({"name": "S", "scope": "custom"})
        assert "🧠" in out

    def test_with_header(self):
        skill = {"name": "Skill", "id": "s-1", "scope": "personal"}
        out = _format_skill(skill, header="✅ Skill Created")
        assert out.startswith("✅ Skill Created")

    def test_marks_explicit_current_revision(self):
        approved_v1 = _format_skill(
            {
                "name": "S",
                "revision_id": "rev-1",
                "status": "approved",
                "is_current": True,
            }
        )
        draft_v2 = _format_skill(
            {
                "name": "S",
                "revision_id": "rev-2",
                "status": "draft",
                "is_current": False,
            }
        )
        rejected_v2 = _format_skill(
            {
                "name": "S",
                "revision_id": "rev-2-rejected",
                "status": "rejected",
                "is_current": False,
            }
        )

        assert "Current: true" in approved_v1
        assert "Current: false" in draft_v2
        assert "Current: false" in rejected_v2
        assert "(current)" not in draft_v2
        assert "(current)" not in rejected_v2

    def test_with_category(self):
        skill = {"name": "S", "scope": "team", "category": "backend"}
        out = _format_skill(skill)
        assert "Category: backend" in out

    def test_no_category(self):
        skill = {"name": "S", "scope": "team"}
        out = _format_skill(skill)
        assert "Category:" not in out

    def test_with_description(self):
        skill = {"name": "S", "scope": "team", "description": "Useful skill"}
        out = _format_skill(skill)
        assert "Description: Useful skill" in out

    def test_with_author(self):
        skill = {"name": "S", "scope": "team", "author": {"name": "Alice"}}
        out = _format_skill(skill)
        assert "Author: Alice" in out

    def test_with_forked_from(self):
        skill = {
            "name": "S",
            "scope": "team",
            "forked_from": {
                "name": "Original Skill",
                "author": {"name": "Bob"},
            },
        }
        out = _format_skill(skill)
        assert "Forked from: Original Skill by Bob" in out

    def test_forked_from_no_author_dict(self):
        skill = {
            "name": "S",
            "scope": "team",
            "forked_from": {"name": "Original", "author": "not-a-dict"},
        }
        out = _format_skill(skill)
        assert "Forked from: Original by Unknown" in out

    def test_inactive_status(self):
        skill = {"name": "S", "scope": "team", "is_active": False}
        out = _format_skill(skill)
        assert "Status: Inactive" in out

    def test_active_does_not_show_status(self):
        skill = {"name": "S", "scope": "team", "is_active": True}
        out = _format_skill(skill)
        assert "Status: Inactive" not in out

    def test_updated_at_snake_case(self):
        skill = {"name": "S", "scope": "team", "updated_at": "2026-03-01T00:00:00Z"}
        out = _format_skill(skill)
        assert "Updated: 01/03/2026" in out

    def test_updated_at_camel_case(self):
        skill = {"name": "S", "scope": "team", "updatedAt": "2026-06-15T00:00:00Z"}
        out = _format_skill(skill)
        assert "Updated: 15/06/2026" in out

    def test_show_content_true(self):
        skill = {"name": "S", "scope": "team", "content": "# My Skill\nRules here"}
        out = _format_skill(skill, show_content=True)
        assert "**Content:**" in out
        assert "# My Skill" in out

    def test_show_content_false(self):
        skill = {"name": "S", "scope": "team", "content": "hidden"}
        out = _format_skill(skill, show_content=False)
        assert "**Content:**" not in out

    def test_defaults(self):
        out = _format_skill({})
        assert "Untitled" in out
        assert "Scope: unknown" in out
        assert "Version: 1.0" in out


def test_formatter_preserves_api_lifecycle_without_local_projection():
    out = _format_skill({"name": "S", "scope": "team", "lifecycle_status": "approved"})
    assert "Lifecycle: approved" in out
    assert "Lifecycle: published" not in out


def test_formats_personal_resource_metadata():
    out = _format_skill(
        {
            "name": "Personal",
            "scope": "personal",
            "author_id": "user-1",
            "owner": {"type": "personal", "id": "user-1"},
            "lifecycle": {"status": "draft"},
            "release": None,
            "origin": {"type": "local_file", "path": "SKILL.md"},
            "supported_agents": ["claude", "codex"],
        }
    )
    assert "Author: user-1" in out
    assert "Owner: personal (user-1)" in out
    assert "Lifecycle: draft" in out
    assert "Origin: local_file" in out
    assert "Path: SKILL.md" in out
    assert "Compatibility: claude, codex" in out


def test_preserves_owner_and_container_metadata():
    out = _format_skill(
        {
            "name": "Deploy",
            "scope": "team",
            "owner": {"type": "team", "id": "team-1"},
            "team": {"id": "team-1", "name": "Platform"},
            "tenant": {"id": "tenant-1", "name": "Acme"},
        }
    )
    assert "Owner: team (team-1)" in out
    assert "Team: Platform (team-1)" in out
    assert "Organization: Acme (tenant-1)" in out


def test_formats_explicit_maintainers_and_supported_runtimes():
    out = _format_skill(
        {
            "name": "Deploy",
            "scope": "team",
            "maintainers": [
                {"id": "user-1", "name": "Alice"},
                {"user": {"id": "user-2", "name": "Bob"}},
            ],
            "supportedAgents": ["codex", "claude"],
            "release": {"version": "3.1", "revisionId": "rev-3"},
        }
    )
    assert "Maintainers: Alice (user-1), Bob (user-2)" in out
    assert "Compatibility: codex, claude" in out
    assert "Release: 3.1" in out


def test_internal_formatter_omits_public_marketplace_fields():
    out = _format_skill(
        {
            "name": "Internal",
            "scope": "team",
            "rating": 4.9,
            "downloads": 123,
            "trending": True,
            "install_count": 456,
            "fork_count": 7,
        }
    )
    lowered = out.lower()
    assert "marketplace" not in lowered
    assert "trending" not in lowered
    assert "rating" not in lowered
    assert "downloads" not in lowered
    assert "install_count" not in lowered
    assert "fork_count" not in lowered


def test_formats_skill_resolution_contract():
    out = _format_skill_resolution(
        {
            "selected": {"name": "Deploy", "scope": "team", "team_id": "team-1"},
            "candidates": [{"scope": "team"}, {"scope": "organization"}],
            "rule": "team > organization > personal",
            "reason": "selected",
            "conflict": False,
        }
    )
    assert "Skill resolution" in out
    assert "Rule: team > organization > personal" in out
    assert "Candidates: 2" in out
    assert "Scope: team" in out


# ---------------------------------------------------------------------------
# _render_export_content
# ---------------------------------------------------------------------------
class TestRenderExportContent:
    def test_cursor_format(self):
        out = _render_export_content(
            name="My Skill",
            description="A test skill",
            content="Rule 1",
            format="cursor",
        )
        assert "---" in out
        assert "description: A test skill" in out
        assert "alwaysApply: true" in out
        assert "Rule 1" in out

    def test_claude_format(self):
        out = _render_export_content(
            name="My Skill", description="desc", content="content", format="claude"
        )
        assert out.startswith("# My Skill")
        assert "content" in out

    def test_copilot_format(self):
        out = _render_export_content(
            name="My Skill", description="desc", content="content", format="copilot"
        )
        assert out.startswith("# My Skill")

    def test_windsurf_format(self):
        out = _render_export_content(
            name="S", description="d", content="c", format="windsurf"
        )
        assert out.startswith("# Windsurf Rules")

    def test_codex_format(self):
        out = _render_export_content(
            name="S", description="d", content="c", format="codex"
        )
        assert "# Codex Instructions" in out

    def test_opencode_format(self):
        out = _render_export_content(
            name="S", description="d", content="c", format="opencode"
        )
        assert "# OpenCode Instructions" in out

    def test_gemini_format(self):
        out = _render_export_content(
            name="S", description="d", content="c", format="gemini"
        )
        assert "# Gemini Rules" in out

    def test_raw_format(self):
        out = _render_export_content(
            name="S", description="d", content="raw content", format="raw"
        )
        assert out == "raw content"

    def test_markdown_format(self):
        out = _render_export_content(
            name="S", description="d", content="md content", format="markdown"
        )
        assert out == "md content"

    def test_empty_format(self):
        out = _render_export_content(
            name="S", description="d", content="plain", format=""
        )
        assert out == "plain"

    def test_unknown_format_returns_content(self):
        out = _render_export_content(
            name="S", description="d", content="fallback", format="unknown_format"
        )
        assert out == "fallback"

    def test_case_insensitive(self):
        out = _render_export_content(
            name="S", description="d", content="c", format="CURSOR"
        )
        assert "alwaysApply: true" in out


# ---------------------------------------------------------------------------
# _export_skill_format
# ---------------------------------------------------------------------------
class TestExportSkillFormat:
    def test_exports_from_dict(self):
        skill = {
            "name": "Review Rules",
            "description": "Code review guidelines",
            "content": "Always check for tests",
        }
        out = _export_skill_format(skill, "claude")
        assert "# Review Rules" in out
        assert "Always check for tests" in out

    def test_missing_fields(self):
        out = _export_skill_format({}, "cursor")
        assert "description:" in out  # empty description
        assert "Untitled" not in out  # name not in cursor output body


# ---------------------------------------------------------------------------
# _export_skills_merged_format
# ---------------------------------------------------------------------------
def test_formats_canonical_release_identity_content_hash_author_and_reason():
    out = _format_skill_release(
        {
            "release_id": "revision-1",
            "skill_id": "skill-1",
            "version": "2.0.0",
            "content_digest": "sha256:release",
            "status": "revoked",
            "created_by": "author-1",
            "changelog": "Release notes",
            "revocation_reason": "Compromised",
        }
    )
    assert "Release ID: revision-1" in out
    assert "Content hash: sha256:release" in out
    assert "Author: author-1" in out
    assert "Changelog: Release notes" in out
    assert "Reason: Compromised" in out


def test_formats_release_content_and_lifecycle_timestamp_when_requested():
    out = _format_skill_release(
        {
            "release_id": "revision-2",
            "skill_id": "skill-1",
            "version": "2.0.0",
            "content_hash": "sha256:two",
            "status": "deprecated",
            "author_id": "author-2",
            "content": "# Release",
            "changelog": "Superseded",
            "reason": "Replaced",
            "reason_at": "2026-09-03T00:00:00Z",
        },
        show_content=True,
    )
    assert "Status: deprecated" in out
    assert "Changelog: Superseded" in out
    assert "Reason: Replaced" in out
    assert "Reason timestamp: 2026-09-03T00:00:00Z" in out
    assert "# Release" in out


def test_formats_lifecycle_audit_with_actor_resource_reason_and_timestamp():
    out = _format_skill_lifecycle(
        {
            "skill_id": "skill-1",
            "previous_state": "published",
            "state": "revoked",
            "actor_id": "admin-1",
            "resource": "skills/skill-1",
            "reason": "Compromised",
            "timestamp": "2026-09-01T00:00:00Z",
        }
    )
    assert "published → revoked" in out
    assert "Actor: admin-1" in out
    assert "Reason: Compromised" in out
    assert "Timestamp: 2026-09-01T00:00:00Z" in out


class TestExportSkillsMergedFormat:
    def test_merges_multiple_skills(self):
        skills = [
            {"content": "Rule A"},
            {"content": "Rule B"},
            {"content": "Rule C"},
        ]
        out = _export_skills_merged_format(skills, "claude")
        assert "# Merged Skills (3)" in out
        assert "Rule A" in out
        assert "Rule B" in out
        assert "Rule C" in out
        assert "---" in out  # separator

    def test_empty_skills_list(self):
        out = _export_skills_merged_format([], "cursor")
        assert "Merged export of 0 skills" in out

    def test_single_skill(self):
        out = _export_skills_merged_format([{"content": "Only one"}], "copilot")
        assert "Merged Skills (1)" in out
        assert "Only one" in out


# ---------------------------------------------------------------------------
# _format_skill_distribution
# ---------------------------------------------------------------------------


def _distribution(status: str, **overrides: object) -> dict:
    return {
        "distributionId": "distribution-1",
        "status": status,
        "ledgerStatus": (
            "applied" if status in {"applied", "noop", "conflict"} else status
        ),
        "skillId": "skill-1",
        "releaseId": "release-2",
        "previousReleaseId": "release-1",
        "runtime": "codex",
        "target": "workspace:/repo",
        "expectedHash": "b" * 64,
        "baseObservedHash": "a" * 64,
        "observedHash": "b" * 64 if status in {"applied", "noop"} else None,
        "idempotencyKey": "request-1",
        "actorId": "actor-1",
        "origin": "api",
        "requestedAt": "2026-08-18T12:00:00Z",
        "failureCode": "RUNTIME_WRITE_FAILED" if status == "failed" else None,
        "diagnostic": (
            "runtime rejected content" if status in {"failed", "conflict"} else None
        ),
        **overrides,
    }


def test_formats_distribution_states_without_claiming_a_local_install():
    from allye_mcp.application.formatters.skill import _format_skill_distribution

    for status in ("pending", "applied", "noop", "failed", "conflict"):
        out = _format_skill_distribution(_distribution(status))
        assert f"Result: {status}" in out
        assert "Previous release: release-1" in out
        assert "Target: workspace:/repo" in out
        assert "installed" not in out.lower()


def test_formats_rollback_audit_and_api_policy_block_without_claiming_local_action():
    from allye_mcp.application.formatters.skill import _format_skill_distribution

    out = _format_skill_distribution(
        _distribution(
            "policy_blocked",
            origin="api:rollback",
            audit={
                "actorId": "actor-1",
                "source": "api:rollback",
                "fromReleaseId": "release-1",
                "targetReleaseId": "release-2",
                "target": "workspace:/repo",
                "reason": "Known-good release",
                "timestamp": "2026-08-19T12:00:00Z",
                "status": "policy_blocked",
            },
            policyReason="Organization policy does not allow rollback",
        )
    )

    assert "From release: release-1" in out
    assert "Target release: release-2" in out
    assert "Audit actor: actor-1" in out
    assert "Audit reason: Known-good release" in out
    assert "Organization policy does not allow rollback" in out
    assert "rollback completed" not in out.lower()


def test_formats_public_succeeded_operation_with_runtime_evidence():
    from allye_mcp.application.formatters.skill import _format_skill_distribution

    out = _format_skill_distribution(
        _distribution(
            "succeeded",
            operationId="operation-1",
            evidence={
                "runtime": "codex",
                "observedHash": "b" * 64,
                "runtimeVersion": "1.0.0",
                "verifiedAt": "2026-08-18T12:01:00Z",
            },
        )
    )

    assert "Result: succeeded" in out
    assert "Operation type: install" in out
    assert "Operation ID: operation-1" in out
    assert "Evidence runtime: codex (1.0.0)" in out
    assert "Evidence hash: " + "b" * 64 in out
    assert "installed" not in out.lower()


def test_preserves_api_succeeded_result_and_evidence_without_local_reclassification():
    from allye_mcp.application.formatters.skill import _format_skill_distribution

    out = _format_skill_distribution(
        _distribution(
            "succeeded",
            operationId="operation-1",
            evidence={
                "runtime": "codex",
                "observedHash": "a" * 64,
                "runtimeVersion": "1.0.0",
                "verifiedAt": "2026-08-18T12:01:00Z",
            },
        )
    )

    assert "Result: succeeded" in out
    assert "Evidence hash: " + "a" * 64 in out


def test_pending_distribution_explicitly_requires_runtime_confirmation():
    from allye_mcp.application.formatters.skill import _format_skill_distribution

    assert "runtime confirmation is still required" in _format_skill_distribution(
        _distribution("pending")
    )


def test_formats_api_failure_or_conflict_diagnostic():
    from allye_mcp.application.formatters.skill import _format_skill_distribution

    out = _format_skill_distribution(_distribution("failed"))
    assert "Failure code: RUNTIME_WRITE_FAILED" in out
    assert "Diagnostic: runtime rejected content" in out


# ---- ALY-16 [BR-10]: the skill team line comes from the one helper ----

_TEAM = {"id": "bbbbbbbb-0000-0000-0000-00000000000b", "name": "B", "prefix": "BB"}
_TEAM_LINE = "Team: B [BB] (bbbbbbbb-0000-0000-0000-00000000000b)"


def _team_lines(out):
    return [line for line in out.splitlines() if line.startswith("Team:")]


def test_skill_echoed_team_replaces_the_skill_team_line():
    # Writes echo through with_team_line ([OPT-01]): one line, never two.
    from allye_mcp.application.presenters import rendered_team_line, with_team_line

    skill = {"name": "S", "team": {"id": "t-1", "name": "Platform"}}
    # Round 2: only the line the formatter rendered for the entity is replaced.
    rendered = rendered_team_line(skill)
    out = with_team_line(
        _format_skill(skill, header="✅ Skill updated"), _TEAM, rendered
    )
    assert _team_lines(out) == [_TEAM_LINE]


def test_skill_team_with_prefix_and_team_id_only():
    assert _team_lines(_format_skill({"name": "S", "team": _TEAM})) == [_TEAM_LINE]
    assert _team_lines(_format_skill({"name": "S", "team_id": "t-1"})) == ["Team: t-1"]


def test_submission_team_line_uses_the_helper():
    out = _format_skill_submission({"submission_id": "s", "team_id": "t-1"})
    assert _team_lines(out) == ["Team: t-1"]
    out = _format_skill_submission(
        {"submission_id": "s", "team": _TEAM}, header="✅ Skill submitted for review"
    )
    assert _team_lines(out) == [_TEAM_LINE]
