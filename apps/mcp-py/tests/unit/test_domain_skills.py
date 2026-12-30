"""Unit tests for allye_mcp.domain.skills.SkillService."""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from allye_mcp.domain.skills import InternalSkillFilters, SkillService

UUID1 = "11111111-1111-1111-1111-111111111111"
UUID2 = "22222222-2222-2222-2222-222222222222"
UUID3 = "33333333-3333-3333-3333-333333333333"
TEAM_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
CANONICAL_FIXTURE = json.loads(
    (
        Path(__file__).resolve().parents[1]
        / "fixtures"
        / "tema-2210-canonical-skill-page.json"
    ).read_text()
)
SUBMISSION_MATRIX = json.loads(
    (
        Path(__file__).resolve().parents[1]
        / "fixtures"
        / "tema-2262-submission-matrix.json"
    ).read_text()
)


@pytest.fixture()
def skill_svc():
    api = MagicMock()
    logger = MagicMock()
    return SkillService(api=api, logger=logger)


class TestSkillCreate:
    async def test_creates_skill(self, skill_svc):
        skill_svc.api.create_skill.return_value = {"id": UUID1, "name": "Skill"}
        result = await skill_svc.skill_create({"name": "Skill"}, team_id=TEAM_ID)
        assert result == {"id": UUID1, "name": "Skill"}

    async def test_strips_none(self, skill_svc):
        skill_svc.api.create_skill.return_value = {"id": UUID1}
        await skill_svc.skill_create(
            {"name": "S", "description": None}, team_id=TEAM_ID
        )
        skill_svc.api.create_skill.assert_called_once_with(
            {"name": "S"}, team_id=TEAM_ID
        )

    async def test_unwraps_data(self, skill_svc):
        skill_svc.api.create_skill.return_value = {"data": {"id": UUID1}}
        result = await skill_svc.skill_create({"name": "S"}, team_id=TEAM_ID)
        assert result == {"id": UUID1}


class TestSkillList:
    async def test_returns_page(self, skill_svc):
        skill_svc.api.list_skills.return_value = [{"id": UUID1}]
        result = await skill_svc.skill_list(team_id=TEAM_ID)
        assert result == {"data": [{"id": UUID1}], "total": 1, "limit": 20, "offset": 0}

    async def test_preserves_literal_canonical_page_envelope_and_skill_metadata(
        self, skill_svc
    ):
        official_page = CANONICAL_FIXTURE["officialPage"]
        mixed_ids = {skill["id"] for skill in CANONICAL_FIXTURE["mixed"]}
        official_ids = {skill["id"] for skill in official_page["data"]}
        skill_svc.api.list_skills.return_value = official_page

        result = await skill_svc.skill_list(
            InternalSkillFilters(
                query=CANONICAL_FIXTURE["filters"]["query"],
                scope=CANONICAL_FIXTURE["filters"]["scope"],
                category=CANONICAL_FIXTURE["filters"]["category"],
                owner=CANONICAL_FIXTURE["filters"]["ownerId"],
                lifecycle=CANONICAL_FIXTURE["filters"]["lifecycle"],
                runtime=CANONICAL_FIXTURE["filters"]["runtime"],
                limit=CANONICAL_FIXTURE["filters"]["limit"],
                offset=CANONICAL_FIXTURE["filters"]["offset"],
                orderBy=CANONICAL_FIXTURE["filters"]["orderBy"],
            ),
            team_id=TEAM_ID,
        )
        assert result == official_page
        assert official_ids.issubset(mixed_ids)
        assert result["data"][0]["owner"] == {"type": "team", "id": TEAM_ID}
        assert result["data"][0]["is_current"] is True
        assert result["data"][0]["supported_agents"] == ["codex"]

    async def test_returns_empty_for_none(self, skill_svc):
        skill_svc.api.list_skills.return_value = None
        result = await skill_svc.skill_list(team_id=TEAM_ID)
        assert result == {"data": [], "total": 0, "limit": 20, "offset": 0}

    async def test_strips_none_filters(self, skill_svc):
        skill_svc.api.list_skills.return_value = []
        await skill_svc.skill_list(team_id=TEAM_ID, query="test", scope=None)
        skill_svc.api.list_skills.assert_called_once_with(
            team_id=TEAM_ID, query="test", limit=20, offset=0
        )

    @pytest.mark.parametrize("alias", ["ownerId", "owner_id", "owner"])
    async def test_forwards_all_owner_aliases_as_owner_id(self, skill_svc, alias):
        skill_svc.api.list_skills.return_value = []
        filters = InternalSkillFilters(**{alias: TEAM_ID})

        await skill_svc.skill_list(filters, team_id=TEAM_ID)

        assert skill_svc.api.list_skills.call_args.kwargs["ownerId"] == TEAM_ID

    async def test_forwards_typed_internal_filters_with_canonical_api_names(
        self, skill_svc
    ):
        skill_svc.api.list_skills.return_value = [{"id": UUID1}]
        filters = InternalSkillFilters(
            scope="team",
            category="backend",
            owner_id=TEAM_ID,
            lifecycle="approved",
            runtime="codex",
            query="deploy",
            limit=7,
            offset=3,
            orderBy="updated_at",
        )

        result = await skill_svc.skill_list(filters, team_id=TEAM_ID, officialOnly=True)

        assert result == {"data": [{"id": UUID1}], "total": 1, "limit": 7, "offset": 3}
        skill_svc.api.list_skills.assert_called_once_with(
            team_id=TEAM_ID,
            scope="team",
            category="backend",
            ownerId=TEAM_ID,
            lifecycle="approved",
            runtime="codex",
            query="deploy",
            limit=7,
            offset=3,
            orderBy="updated_at",
            officialOnly=True,
        )

    async def test_keeps_two_page_offsets_coherent_without_duplicates(self, skill_svc):
        skill_svc.api.list_skills.side_effect = [
            {"data": [{"id": UUID1}], "total": 2, "limit": 1, "offset": 0},
            {"data": [{"id": UUID2}], "total": 2, "limit": 1, "offset": 1},
        ]

        first = await skill_svc.skill_list(
            InternalSkillFilters(limit=1, offset=0), team_id=TEAM_ID
        )
        second = await skill_svc.skill_list(
            InternalSkillFilters(limit=1, offset=1), team_id=TEAM_ID
        )

        assert first == {"data": [{"id": UUID1}], "total": 2, "limit": 1, "offset": 0}
        assert second == {"data": [{"id": UUID2}], "total": 2, "limit": 1, "offset": 1}
        assert {item["id"] for item in first["data"] + second["data"]} == {UUID1, UUID2}

    async def test_preserves_api_authorization_errors(self, skill_svc):
        error = PermissionError("HTTP 403 calling /api/skills: forbidden")
        skill_svc.api.list_skills.side_effect = error

        with pytest.raises(PermissionError, match="HTTP 403"):
            await skill_svc.skill_list(
                InternalSkillFilters(limit=20, offset=0), team_id=TEAM_ID
            )


class TestSkillEditorGrants:
    async def test_transports_editor_grants_with_selected_team_without_policy(
        self, skill_svc
    ):
        grant = {"id": "grant-1", "skill_id": UUID1, "user_id": UUID2}
        skill_svc.api.list_skill_grants.return_value = [grant]
        skill_svc.api.grant_skill.return_value = grant
        skill_svc.api.revoke_skill_grant.return_value = {
            **grant,
            "revoked_at": "2026-09-02T00:00:00Z",
        }

        assert await skill_svc.skill_list_grants(UUID1, team_id=TEAM_ID) == [grant]
        assert await skill_svc.skill_grant(UUID1, UUID2, team_id=TEAM_ID) == grant
        assert (await skill_svc.skill_revoke_grant(UUID1, UUID2, team_id=TEAM_ID))[
            "revoked_at"
        ]

        skill_svc.api.list_skill_grants.assert_called_once_with(UUID1, team_id=TEAM_ID)
        skill_svc.api.grant_skill.assert_called_once_with(UUID1, UUID2, team_id=TEAM_ID)
        skill_svc.api.revoke_skill_grant.assert_called_once_with(
            UUID1, UUID2, team_id=TEAM_ID
        )

    @pytest.mark.parametrize(
        "method", ["list_skill_grants", "grant_skill", "revoke_skill_grant"]
    )
    async def test_preserves_editor_grant_api_errors(self, skill_svc, method):
        getattr(skill_svc.api, method).side_effect = PermissionError(
            "HTTP 403 editor grant error"
        )
        operation = (
            skill_svc.skill_list_grants(UUID1, team_id=TEAM_ID)
            if method == "list_skill_grants"
            else (
                skill_svc.skill_grant(UUID1, UUID2, team_id=TEAM_ID)
                if method == "grant_skill"
                else skill_svc.skill_revoke_grant(UUID1, UUID2, team_id=TEAM_ID)
            )
        )
        with pytest.raises(PermissionError, match="HTTP 403"):
            await operation


class TestSkillResolve:
    async def test_resolves_skill_by_slug_without_selected_team(self, skill_svc):
        skill_svc.api.resolve_skill.return_value = {
            "selected": {"id": UUID1, "scope": "organization"},
            "candidates": [{"id": UUID1, "scope": "organization"}],
            "scope": "organization",
            "owner": {"type": "organization", "id": "tenant-1"},
            "rule": "team > organization > personal",
            "reason": "selected",
            "conflict": False,
        }

        result = await skill_svc.skill_resolve("deploy", team_id=None)

        assert result["scope"] == "organization"
        skill_svc.api.resolve_skill.assert_called_once_with("deploy", team_id=None)


class TestSkillGet:
    async def test_returns_dict(self, skill_svc):
        skill_svc.api.get_skill.return_value = {"id": UUID1, "name": "S"}
        result = await skill_svc.skill_get(UUID1, team_id=TEAM_ID)
        assert result == {"id": UUID1, "name": "S"}

    async def test_unwraps_data(self, skill_svc):
        skill_svc.api.get_skill.return_value = {"data": {"id": UUID1}}
        result = await skill_svc.skill_get(UUID1, team_id=TEAM_ID)
        assert result == {"id": UUID1}


class TestSkillUpdate:
    async def test_updates_skill(self, skill_svc):
        skill_svc.api.update_skill.return_value = {"id": UUID1}
        result = await skill_svc.skill_update(
            UUID1, {"name": "Updated"}, team_id=TEAM_ID
        )
        assert result == {"id": UUID1}

    async def test_strips_none(self, skill_svc):
        skill_svc.api.update_skill.return_value = {"id": UUID1}
        await skill_svc.skill_update(
            UUID1, {"name": "U", "desc": None}, team_id=TEAM_ID
        )
        skill_svc.api.update_skill.assert_called_once_with(
            UUID1, {"name": "U"}, team_id=TEAM_ID
        )


class TestSkillDelete:
    async def test_deletes_skill(self, skill_svc):
        skill_svc.api.delete_skill.return_value = None
        await skill_svc.skill_delete(UUID1, team_id=TEAM_ID)
        skill_svc.api.delete_skill.assert_called_once_with(UUID1, team_id=TEAM_ID)


class TestSkillFork:
    async def test_forks_skill(self, skill_svc):
        skill_svc.api.fork_skill.return_value = {"id": UUID2}
        result = await skill_svc.skill_fork(
            UUID1, {"name": "Fork", "slug": "fork-key"}, team_id=TEAM_ID
        )
        assert result == {"id": UUID2}
        skill_svc.api.fork_skill.assert_called_once_with(
            UUID1, {"name": "Fork", "slug": "fork-key"}, team_id=TEAM_ID
        )


class TestSkillForkPersonal:
    async def test_forks_from_explicit_release_without_team_destination(
        self, skill_svc
    ):
        skill_svc.api.fork_personal_skill.return_value = {
            "id": UUID2,
            "scope": "personal",
            "version": "2.0.0",
            "lifecycle_status": "draft",
            "forkedFrom": {"id": UUID1},
            "owner": {"type": "personal", "id": "user-1"},
            "sourceRelease": {
                "id": UUID2,
                "version": "2.0.0",
                "contentDigest": "sha256:source",
            },
        }

        result = await skill_svc.skill_fork_personal(
            UUID1, "44444444-4444-4444-4444-444444444444", name="Personal copy"
        )

        assert result["scope"] == "personal"
        assert result["sourceRelease"]["contentDigest"] == "sha256:source"
        skill_svc.api.fork_personal_skill.assert_called_once_with(
            UUID1,
            "44444444-4444-4444-4444-444444444444",
            name="Personal copy",
        )

    @pytest.mark.parametrize(
        "payload",
        [
            {},
            {"data": {}},
            {"scope": "personal"},
            {
                "scope": "personal",
                "version": "2.0.0",
                "lifecycle_status": "draft",
                "forkedFrom": {"id": UUID1},
                "owner": {"type": "personal", "id": "user-1"},
                "sourceRelease": {"id": UUID2, "version": "2.0.0", "contentDigest": ""},
            },
            {
                "scope": "personal",
                "version": "2.0.0",
                "lifecycle_status": "draft",
                "forkedFrom": {"id": UUID1},
                "owner": {"type": "personal"},
                "sourceRelease": {
                    "id": UUID2,
                    "version": "2.0.0",
                    "contentDigest": "sha256:source",
                },
            },
        ],
    )
    async def test_rejects_empty_or_malformed_success_payloads(
        self, skill_svc, payload
    ):
        skill_svc.api.fork_personal_skill.return_value = payload

        with pytest.raises(ValueError, match="Invalid personal skill fork response"):
            await skill_svc.skill_fork_personal(
                UUID1, "44444444-4444-4444-4444-444444444444"
            )

    async def test_preserves_api_errors(self, skill_svc):
        error = PermissionError("HTTP 403 calling /api/skills/source/fork: forbidden")
        skill_svc.api.fork_personal_skill.side_effect = error

        with pytest.raises(PermissionError, match="HTTP 403"):
            await skill_svc.skill_fork_personal(
                UUID1, "44444444-4444-4444-4444-444444444444"
            )


class TestPersonalSkillImport:
    async def test_imports_personal_github_without_team_destination(self, skill_svc):
        skill_svc.api.import_personal_skill.return_value = [{"id": UUID1}]
        result = await skill_svc.skill_import_personal(
            "https://github.com/o/r", paths=["SKILL.md"]
        )
        assert result == [{"id": UUID1}]
        skill_svc.api.import_personal_skill.assert_called_once_with(
            "https://github.com/o/r",
            paths=["SKILL.md"],
            source_branch=None,
            team_id=None,
        )

    async def test_imports_personal_files_without_team_destination(self, skill_svc):
        skill_svc.api.import_personal_file.return_value = [{"id": UUID1}]
        result = await skill_svc.skill_import_personal_file(
            [{"path": "SKILL.md", "content": "# S"}]
        )
        assert result == [{"id": UUID1}]
        skill_svc.api.import_personal_file.assert_called_once_with(
            [{"path": "SKILL.md", "content": "# S"}], team_id=None
        )


class TestSkillExport:
    async def test_forwards_export_to_the_api_without_local_rendering(self, skill_svc):
        skill_svc.api.export_skill.return_value = "exported content"

        result = await skill_svc.skill_export(UUID1, "cursor", team_id=TEAM_ID)

        assert result == "exported content"
        skill_svc.api.export_skill.assert_called_once_with(
            UUID1, "cursor", team_id=TEAM_ID
        )
        skill_svc.api.get_skill.assert_not_called()


class TestSkillExportMerged:
    def test_selected_merged_export_has_no_stale_service_or_client_adapter(self):
        from allye_mcp.infrastructure.allye_api.client import AllyeApiClient

        assert not hasattr(SkillService, "skill_export_merged")
        assert not hasattr(AllyeApiClient, "export_merged_skills")


class TestSkillImportGithub:
    async def test_imports_all_skills(self, skill_svc):
        skill_svc.api.import_github_skill.return_value = [{"id": UUID1}, {"id": UUID2}]
        result = await skill_svc.skill_import_github(
            "https://github.com/org/repo",
            scope="personal",
            paths=["a.md", "b.md"],
            team_id=None,
        )
        assert result == [{"id": UUID1}, {"id": UUID2}]
        skill_svc.api.import_github_skill.assert_called_once_with(
            "https://github.com/org/repo",
            scope="personal",
            paths=["a.md", "b.md"],
            team_id=None,
        )


class TestSkillSubmissionLifecycle:
    async def test_submits_explicit_matrix_payload_and_preserves_api_response(
        self, skill_svc
    ):
        assert SUBMISSION_MATRIX["releaseId"] == SUBMISSION_MATRIX["revisionId"]
        assert SUBMISSION_MATRIX["lifecycle"] == "in_review"
        assert SUBMISSION_MATRIX["submissionStatus"] == "pending"
        submission = {
            "submission_id": SUBMISSION_MATRIX["submissionId"],
            "skill_id": SUBMISSION_MATRIX["skillId"],
            "revision_id": SUBMISSION_MATRIX["releaseId"],
            "scope": SUBMISSION_MATRIX["scope"],
            "tenant_id": SUBMISSION_MATRIX["tenantId"],
            "team_id": SUBMISSION_MATRIX["otherTeamId"],
            "status": SUBMISSION_MATRIX["submissionStatus"],
        }
        skill_svc.api.submit_skill_for_review.return_value = submission

        result = await skill_svc.skill_submit_for_review(
            SUBMISSION_MATRIX["skillId"],
            revision_id=SUBMISSION_MATRIX["releaseId"],
            scope=SUBMISSION_MATRIX["scope"],
            tenant_id=SUBMISSION_MATRIX["tenantId"],
            skill_team_id=SUBMISSION_MATRIX["otherTeamId"],
            comment="Please review",
            team_id=SUBMISSION_MATRIX["otherTeamId"],
        )

        assert result == submission
        skill_svc.api.submit_skill_for_review.assert_called_once_with(
            SUBMISSION_MATRIX["skillId"],
            revision_id=SUBMISSION_MATRIX["releaseId"],
            scope=SUBMISSION_MATRIX["scope"],
            tenant_id=SUBMISSION_MATRIX["tenantId"],
            skill_team_id=SUBMISSION_MATRIX["otherTeamId"],
            comment="Please review",
            team_id=SUBMISSION_MATRIX["otherTeamId"],
        )

    @pytest.mark.parametrize("status", [403, 404, 409, 422])
    async def test_preserves_equivalent_api_submission_errors(self, skill_svc, status):
        error = PermissionError(f"HTTP {status} calling /api/skills/submissions: error")
        skill_svc.api.submit_skill_for_review.side_effect = error

        with pytest.raises(PermissionError, match=f"HTTP {status}"):
            await skill_svc.skill_submit_for_review(
                SUBMISSION_MATRIX["skillId"],
                revision_id=SUBMISSION_MATRIX["releaseId"],
                scope=SUBMISSION_MATRIX["scope"],
                tenant_id=SUBMISSION_MATRIX["tenantId"],
                skill_team_id=SUBMISSION_MATRIX["otherTeamId"],
                team_id=SUBMISSION_MATRIX["otherTeamId"],
            )

    @pytest.mark.parametrize("status", SUBMISSION_MATRIX["errorCodes"].values())
    async def test_gets_submission_by_matrix_id_and_preserves_api_error(
        self, skill_svc, status
    ):
        error = PermissionError(
            f"HTTP {status} calling /api/skills/skill/submissions/submission: error"
        )
        skill_svc.api.get_skill_submission.side_effect = error

        with pytest.raises(PermissionError, match=f"HTTP {status}"):
            await skill_svc.skill_get_submission(
                SUBMISSION_MATRIX["skillId"],
                SUBMISSION_MATRIX["submissionId"],
                team_id=SUBMISSION_MATRIX["otherTeamId"],
            )

        skill_svc.api.get_skill_submission.assert_called_once_with(
            SUBMISSION_MATRIX["skillId"],
            SUBMISSION_MATRIX["submissionId"],
            team_id=SUBMISSION_MATRIX["otherTeamId"],
        )


class TestSkillSubmissionDecision:
    async def test_decides_submission_with_explicit_payload_and_selected_team(
        self, skill_svc
    ):
        decision = {
            "submission_id": SUBMISSION_MATRIX["submissionId"],
            "skill_id": SUBMISSION_MATRIX["skillId"],
            "revision_id": SUBMISSION_MATRIX["releaseId"],
            "author_id": UUID2,
            "decider_id": UUID3,
            "decided_at": "2026-08-21T10:00:00Z",
            "decision": "approve",
            "result": "approved",
            "comment": "Looks good",
            "release_id": SUBMISSION_MATRIX["releaseId"],
            "version": "1.0.0",
            "published_at": "2026-08-21T10:00:00Z",
            "release": {
                "release_id": SUBMISSION_MATRIX["releaseId"],
                "version": "1.0.0",
                "published_at": "2026-08-21T10:00:00Z",
            },
        }
        skill_svc.api.decide_skill_submission.return_value = decision

        result = await skill_svc.skill_decide_submission(
            SUBMISSION_MATRIX["submissionId"],
            decision="approved",
            comment="Looks good",
            version="1.0.0",
            team_id=SUBMISSION_MATRIX["otherTeamId"],
        )

        assert result == decision
        skill_svc.api.decide_skill_submission.assert_called_once_with(
            SUBMISSION_MATRIX["submissionId"],
            decision="approved",
            comment="Looks good",
            version="1.0.0",
            team_id=SUBMISSION_MATRIX["otherTeamId"],
        )

    async def test_rejection_decision_has_no_release(self, skill_svc):
        skill_svc.api.decide_skill_submission.return_value = {
            "submission_id": SUBMISSION_MATRIX["submissionId"],
            "decision": "reject",
            "result": "rejected",
            "comment": "Missing security guidance",
            "release_id": None,
            "release": None,
        }

        result = await skill_svc.skill_decide_submission(
            SUBMISSION_MATRIX["submissionId"],
            decision="rejected",
            comment="Missing security guidance",
            team_id=SUBMISSION_MATRIX["otherTeamId"],
        )

        assert result["result"] == "rejected"
        assert result["release"] is None
        skill_svc.api.decide_skill_submission.assert_called_once_with(
            SUBMISSION_MATRIX["submissionId"],
            decision="rejected",
            comment="Missing security guidance",
            version=None,
            team_id=SUBMISSION_MATRIX["otherTeamId"],
        )

    @pytest.mark.parametrize("status", SUBMISSION_MATRIX["errorCodes"].values())
    async def test_decision_preserves_api_error_codes_without_local_policy(
        self, skill_svc, status
    ):
        error = PermissionError(
            f"HTTP {status} calling /api/skills/submissions/decision: error"
        )
        skill_svc.api.decide_skill_submission.side_effect = error

        with pytest.raises(PermissionError, match=f"HTTP {status}"):
            await skill_svc.skill_decide_submission(
                SUBMISSION_MATRIX["submissionId"],
                decision="approved",
                comment="Looks good",
                team_id=SUBMISSION_MATRIX["otherTeamId"],
            )

    async def test_gets_submission_decision_by_skill_and_submission_id(self, skill_svc):
        skill_svc.api.get_skill_submission_decision.return_value = {
            "submission_id": SUBMISSION_MATRIX["submissionId"],
            "skill_id": SUBMISSION_MATRIX["skillId"],
            "result": "approved",
            "release_id": SUBMISSION_MATRIX["releaseId"],
        }

        result = await skill_svc.skill_get_submission_decision(
            SUBMISSION_MATRIX["skillId"],
            SUBMISSION_MATRIX["submissionId"],
            team_id=SUBMISSION_MATRIX["otherTeamId"],
        )

        assert result["release_id"] == SUBMISSION_MATRIX["releaseId"]
        skill_svc.api.get_skill_submission_decision.assert_called_once_with(
            SUBMISSION_MATRIX["skillId"],
            SUBMISSION_MATRIX["submissionId"],
            team_id=SUBMISSION_MATRIX["otherTeamId"],
        )

    @pytest.mark.parametrize("status", SUBMISSION_MATRIX["errorCodes"].values())
    async def test_get_submission_decision_preserves_api_error_codes(
        self, skill_svc, status
    ):
        error = PermissionError(
            f"HTTP {status} calling /api/skills/submissions/decision: error"
        )
        skill_svc.api.get_skill_submission_decision.side_effect = error

        with pytest.raises(PermissionError, match=f"HTTP {status}"):
            await skill_svc.skill_get_submission_decision(
                SUBMISSION_MATRIX["skillId"],
                SUBMISSION_MATRIX["submissionId"],
                team_id=SUBMISSION_MATRIX["otherTeamId"],
            )


class TestSkillReleaseHistory:
    async def test_forwards_real_release_projection_for_list_and_get_without_rewriting_nullable_metadata(
        self, skill_svc
    ):
        present = {
            "release_id": UUID2,
            "skill_id": UUID1,
            "version": "2.0.0",
            "content_hash": "body-hash",
            "canonical_hash": "a" * 64,
            "origin": {"url": "https://example.test/skill", "author": "Ada"},
            "license": "MIT",
            "compatibility": {"agents": ["pi"]},
            "container": {"type": "team", "id": TEAM_ID},
            "status": "approved",
            "author_id": "author-1",
        }
        unavailable = {
            "release_id": UUID1,
            "skill_id": UUID1,
            "version": "1.0.0",
            "content_hash": "old-body-hash",
            "canonical_hash": None,
            "origin": None,
            "license": None,
            "compatibility": None,
            "container": {"type": "personal", "id": "author-1"},
            "status": "deprecated",
            "author_id": "author-1",
        }
        page = {"data": [present, unavailable], "total": 2, "limit": 2, "offset": 0}
        skill_svc.api.list_skill_releases.return_value = page
        skill_svc.api.get_skill_release.return_value = unavailable

        assert (
            await skill_svc.skill_release_list(
                UUID1, status="deprecated", limit=2, offset=0, team_id=TEAM_ID
            )
            == page
        )
        assert (
            await skill_svc.skill_release_get(
                UUID1, UUID1, include_content=False, team_id=TEAM_ID
            )
            == unavailable
        )
        skill_svc.api.list_skill_releases.assert_called_once_with(
            UUID1, status="deprecated", limit=2, offset=0, team_id=TEAM_ID
        )
        skill_svc.api.get_skill_release.assert_called_once_with(
            UUID1, UUID1, include_content=False, team_id=TEAM_ID
        )

    async def test_release_get_preserves_api_errors(self, skill_svc):
        skill_svc.api.get_skill_release.side_effect = PermissionError(
            "HTTP 403 release error"
        )
        with pytest.raises(PermissionError, match="HTTP 403"):
            await skill_svc.skill_release_get(
                UUID1, UUID2, include_content=False, team_id=TEAM_ID
            )


class TestSkillReleaseTransport:
    async def test_transports_canonical_release_actions_without_local_policy(
        self, skill_svc
    ):
        release = {
            "release_id": UUID2,
            "skill_id": UUID1,
            "version": "2.0.0",
            "content_digest": "sha256:release",
            "status": "approved",
            "created_by": "author-1",
            "changelog": "Release notes",
        }
        skill_svc.api.create_skill_release.return_value = release
        skill_svc.api.publish_skill_release.return_value = release
        skill_svc.api.deprecate_skill_release.return_value = {
            **release,
            "status": "deprecated",
            "deprecation_reason": "Superseded",
        }
        skill_svc.api.revoke_skill_release.return_value = {
            **release,
            "status": "revoked",
            "revocation_reason": "Compromised",
        }

        assert (
            await skill_svc.skill_release_create(
                UUID1, {"content": "# Release"}, team_id=TEAM_ID
            )
            == release
        )
        assert (
            await skill_svc.skill_release_publish(
                UUID1,
                release_id=UUID2,
                version="2.0.0",
                changelog="Release notes",
                team_id=TEAM_ID,
            )
            == release
        )
        assert (
            await skill_svc.skill_release_deprecate(
                UUID1, UUID2, "Superseded", team_id=TEAM_ID
            )
        )["status"] == "deprecated"
        assert (
            await skill_svc.skill_release_revoke(
                UUID1, UUID2, "Compromised", team_id=TEAM_ID
            )
        )["status"] == "revoked"
        skill_svc.api.publish_skill_release.assert_called_once_with(
            UUID1,
            release_id=UUID2,
            version="2.0.0",
            changelog="Release notes",
            team_id=TEAM_ID,
        )


class TestSkillLifecycleRegressionMatrix:
    async def test_transports_archive_revoke_and_lifecycle_with_selected_team(
        self, skill_svc
    ):
        transition = {
            "skill_id": UUID1,
            "previous_state": "published",
            "state": "revoked",
            "actor_id": "admin",
            "resource": f"skills/{UUID1}",
            "reason": "Compromised",
            "timestamp": "2026-09-01T00:00:00Z",
        }
        skill_svc.api.archive_skill.return_value = transition
        skill_svc.api.revoke_skill.return_value = transition
        skill_svc.api.get_skill_lifecycle.return_value = transition
        assert (
            await skill_svc.skill_archive(UUID1, "Compromised", team_id=TEAM_ID)
            == transition
        )
        assert (
            await skill_svc.skill_revoke(UUID1, "Compromised", team_id=TEAM_ID)
            == transition
        )
        assert await skill_svc.skill_get_lifecycle(UUID1, team_id=TEAM_ID) == transition
        skill_svc.api.archive_skill.assert_called_once_with(
            UUID1, "Compromised", team_id=TEAM_ID
        )

    @pytest.mark.parametrize(
        "method", ["archive_skill", "revoke_skill", "get_skill_lifecycle"]
    )
    async def test_non_http_transport_errors_propagate_without_empty_success(
        self, skill_svc, method
    ):
        getattr(skill_svc.api, method).side_effect = ConnectionError(
            "connection refused"
        )
        if method == "archive_skill":
            operation = skill_svc.skill_archive(UUID1, "Compromised", team_id=TEAM_ID)
        elif method == "revoke_skill":
            operation = skill_svc.skill_revoke(UUID1, "Compromised", team_id=TEAM_ID)
        else:
            operation = skill_svc.skill_get_lifecycle(UUID1, team_id=TEAM_ID)
        with pytest.raises(ConnectionError, match="connection refused"):
            await operation


class TestSkillDistributionTransport:
    async def test_forwards_explicit_release_update_without_local_selection(
        self, skill_svc
    ):
        result = {
            "distributionId": "distribution-1",
            "status": "pending",
            "releaseId": UUID2,
            "previousReleaseId": UUID1,
        }
        skill_svc.api.request_skill_distribution.return_value = result

        assert (
            await skill_svc.skill_distribution_update(
                UUID1,
                release_id=UUID2,
                runtime="codex",
                runtime_version="1.0.0",
                allow_experimental=False,
                target="workspace:/repo",
                base_release_id=UUID1,
                observed_hash="a" * 64,
                idempotency_key="request-1",
                team_id=TEAM_ID,
            )
            == result
        )
        skill_svc.api.request_skill_distribution.assert_called_once_with(
            UUID1,
            release_id=UUID2,
            runtime="codex",
            runtime_version="1.0.0",
            allow_experimental=False,
            target="workspace:/repo",
            base_release_id=UUID1,
            observed_hash="a" * 64,
            idempotency_key="request-1",
            team_id=TEAM_ID,
        )

    async def test_forwards_explicit_rollback_without_local_predecessor_selection(
        self, skill_svc
    ):
        result = {
            "distributionId": "distribution-rollback-1",
            "status": "pending",
            "releaseId": UUID1,
            "previousReleaseId": UUID2,
        }
        skill_svc.api.request_skill_distribution_rollback.return_value = result

        assert (
            await skill_svc.skill_distribution_rollback(
                UUID1,
                target_release_id=UUID2,
                runtime="codex",
                runtime_version="1.0.0",
                allow_experimental=False,
                target="workspace:/repo",
                observed_hash="a" * 64,
                idempotency_key="rollback-1",
                reason="Known-good release",
                team_id=TEAM_ID,
            )
            == result
        )
        skill_svc.api.request_skill_distribution_rollback.assert_called_once_with(
            UUID1,
            {
                "targetReleaseId": UUID2,
                "runtime": "codex",
                "runtimeVersion": "1.0.0",
                "allowExperimental": False,
                "target": "workspace:/repo",
                "observedHash": "a" * 64,
                "idempotencyKey": "rollback-1",
                "reason": "Known-good release",
            },
            team_id=TEAM_ID,
        )

    async def test_forwards_complete_evidence_and_failure_detail(self, skill_svc):
        skill_svc.api.complete_skill_distribution.return_value = {"status": "succeeded"}
        skill_svc.api.fail_skill_distribution.return_value = {"status": "failed"}

        assert (
            await skill_svc.skill_distribution_complete(
                UUID1,
                UUID3,
                observed_hash="b" * 64,
                runtime_version="1.0.0",
                verified_at="2026-08-18T12:01:00Z",
                team_id=TEAM_ID,
            )
        )["status"] == "succeeded"
        assert (
            await skill_svc.skill_distribution_fail(
                UUID1,
                UUID3,
                code="RUNTIME_WRITE_FAILED",
                message="runtime rejected content",
                team_id=TEAM_ID,
            )
        )["status"] == "failed"
        skill_svc.api.complete_skill_distribution.assert_called_once_with(
            UUID1,
            UUID3,
            observed_hash="b" * 64,
            runtime_version="1.0.0",
            verified_at="2026-08-18T12:01:00Z",
            team_id=TEAM_ID,
        )
        skill_svc.api.fail_skill_distribution.assert_called_once_with(
            UUID1,
            UUID3,
            code="RUNTIME_WRITE_FAILED",
            diagnostic="runtime rejected content",
            team_id=TEAM_ID,
        )

    @pytest.mark.parametrize(
        "status", ["pending", "succeeded", "noop", "failed", "conflict"]
    )
    async def test_preserves_distribution_result_and_api_errors_without_policy(
        self, skill_svc, status
    ):
        skill_svc.api.request_skill_distribution.return_value = {"status": status}
        assert (
            await skill_svc.skill_distribution_update(
                UUID1,
                release_id=UUID2,
                runtime="codex",
                runtime_version="1.0.0",
                allow_experimental=False,
                target="workspace:/repo",
                base_release_id=UUID1,
                observed_hash="a" * 64,
                idempotency_key=f"request-{status}",
                team_id=TEAM_ID,
            )
        )["status"] == status
        skill_svc.api.request_skill_distribution.side_effect = PermissionError(
            "HTTP 409 release revoked"
        )
        with pytest.raises(PermissionError, match="HTTP 409"):
            await skill_svc.skill_distribution_update(
                UUID1,
                release_id=UUID2,
                runtime="codex",
                runtime_version="1.0.0",
                allow_experimental=False,
                target="workspace:/repo",
                base_release_id=UUID1,
                observed_hash="a" * 64,
                idempotency_key=f"retry-{status}",
                team_id=TEAM_ID,
            )

    async def test_forwards_claude_export_without_local_installation_policy(
        self, skill_svc
    ):
        result = {
            "operation": "export",
            "operationId": "operation-export-1",
            "status": "pending",
            "runtime": "claude",
            "releaseId": UUID2,
        }
        skill_svc.api.request_claude_skill_export.return_value = result

        assert (
            await skill_svc.skill_distribution_export(
                UUID1,
                release_id=UUID2,
                runtime="claude",
                runtime_version="1.0.0",
                allow_experimental=False,
                target="claude:global",
                idempotency_key="export-1",
                team_id=TEAM_ID,
            )
            == result
        )
        skill_svc.api.request_claude_skill_export.assert_called_once_with(
            UUID1,
            release_id=UUID2,
            runtime="claude",
            runtime_version="1.0.0",
            allow_experimental=False,
            target="claude:global",
            idempotency_key="export-1",
            team_id=TEAM_ID,
        )


class TestAllyeApiClientSkillsParity:
    def test_crud_forwards_api_methods_routes_payloads_and_team_context(self):
        from allye_mcp.infrastructure.allye_api.client import AllyeApiClient

        client = AllyeApiClient("https://api.example.test", None)
        payload = {
            "scope": "team",
            "name": "Deploy",
            "content": "# Deploy",
            "category": "devops",
        }
        with patch.object(
            AllyeApiClient, "_request_with_team", autospec=True, return_value={}
        ) as request:
            client.create_skill(payload, team_id=TEAM_ID)
            request.assert_called_once_with(
                client, "POST", "/api/skills", json=payload, team_id=TEAM_ID
            )
            request.reset_mock()

            client.list_skills(scope="team", limit=10, offset=2, team_id=TEAM_ID)
            request.assert_called_once_with(
                client,
                "GET",
                "/api/skills",
                team_id=TEAM_ID,
                params={"scope": "team", "limit": 10, "offset": 2},
            )
            request.reset_mock()

            client.get_skill(UUID1, team_id=TEAM_ID)
            request.assert_called_once_with(
                client, "GET", f"/api/skills/{UUID1}", team_id=TEAM_ID
            )
            request.reset_mock()

            client.update_skill(UUID1, {"description": "updated"}, team_id=TEAM_ID)
            request.assert_called_once_with(
                client,
                "PATCH",
                f"/api/skills/{UUID1}",
                json={"description": "updated"},
                team_id=TEAM_ID,
            )
            request.reset_mock()

            client.delete_skill(UUID1, team_id=TEAM_ID)
            request.assert_called_once_with(
                client, "DELETE", f"/api/skills/{UUID1}", team_id=TEAM_ID
            )

    def test_github_import_forwards_the_personal_draft_dto_without_publication(self):
        from allye_mcp.infrastructure.allye_api.client import AllyeApiClient

        client = AllyeApiClient("https://api.example.test", None)
        with patch.object(
            AllyeApiClient,
            "_request_with_team",
            autospec=True,
            return_value=[
                {
                    "scope": "personal",
                    "lifecycle_status": "draft",
                    "origin": {"url": "https://github.com/o/r"},
                }
            ],
        ) as request:
            result = client.import_github_skill(
                "https://github.com/o/r",
                scope="personal",
                paths=["skills/deploy/SKILL.md"],
                team_id=None,
            )

        assert result[0]["lifecycle_status"] == "draft"
        assert result[0]["origin"]["url"] == "https://github.com/o/r"
        request.assert_called_once_with(
            client,
            "POST",
            "/api/skills/import",
            team_id=None,
            json={
                "url": "https://github.com/o/r",
                "scope": "personal",
                "paths": ["skills/deploy/SKILL.md"],
            },
        )
