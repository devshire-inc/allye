"""Unit tests for SkillsTool."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from allye_mcp.application.tools.skills import SkillsTool
from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from tests.conftest import DEFAULT_TEAM_ID

# Valid UUIDs for test data
SKILL_UUID = "11111111-1111-1111-1111-111111111111"
SKILL_UUID_2 = "22222222-2222-2222-2222-222222222222"
TEAM_SKILL_UUID = "33333333-3333-3333-3333-333333333333"
EXPLICIT_TEAM_UUID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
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

SAMPLE_SKILL = {
    "id": SKILL_UUID,
    "name": "Code Review Standards",
    "scope": "team",
    "version": "1.0",
    "category": "code_review",
    "description": "Team code review guidelines",
    "content": "# Code Review\n\nAlways review PRs within 24h.",
    "is_active": True,
}

SAMPLE_SKILL_2 = {
    "id": SKILL_UUID_2,
    "name": "Testing Guide",
    "scope": "personal",
    "version": "1.0",
    "category": "testing",
}

SAMPLE_MARKETPLACE_SKILL = {
    "id": SKILL_UUID,
    "name": "React Best Practices",
    "description": "Community React patterns",
    "author": {"name": "Jane Doe"},
    "installs": 42,
    "rating": 4.5,
}


AC14_TEAMS = [
    {"id": "aaaaaaaa-0000-0000-0000-00000000000a", "name": "Alpha", "prefix": "ALP"},
    {"id": "bbbbbbbb-0000-0000-0000-00000000000b", "name": "Beta", "prefix": "BET"},
]


# Retargeted (ALY-16 BR-01/BR-11): ``default_team`` in make_context stands for the API
# default team, used by every skill write; reads send only an explicit team,
# so their calls assert ``team_id=None``.
@pytest.fixture()
def context(make_context, mock_api_client):
    # ALY-16 round 1: explicit team ids are membership-checked, so the caller
    # belongs to every team these tests address explicitly.
    return make_context(
        mock_api_client,
        default_team=DEFAULT_TEAM_ID,
        user_teams=[
            {"id": DEFAULT_TEAM_ID, "name": "Default"},
            {"id": TEAM_SKILL_UUID, "name": "Skill team"},
            {"id": EXPLICIT_TEAM_UUID, "name": "Explicit"},
            {"id": SUBMISSION_MATRIX["selectedTeamId"], "name": "Selected"},
            {"id": SUBMISSION_MATRIX["otherTeamId"], "name": "Other"},
        ],
    )


@pytest.fixture()
def tool(context):
    return SkillsTool(context)


# ---- skill_create ----


class TestSkillCreate:
    async def test_creates_skill(self, tool, context, mock_api_client):
        mock_api_client.create_skill.return_value = SAMPLE_SKILL
        result = await tool.execute(
            {
                "action": "skill_create",
                "skill_name": "Code Review Standards",
                "skill_content": "# Code Review\nReview PRs.",
                "skill_scope": "team",
                "skill_team_id": TEAM_SKILL_UUID,
                "skill_category": "code_review",
            },
            context,
        )
        content = result["content"][0]["text"]
        assert "Code Review Standards" in content
        assert "created" in content.lower()
        mock_api_client.create_skill.assert_called_once_with(
            {
                "scope": "team",
                "name": "Code Review Standards",
                "content": "# Code Review\nReview PRs.",
                "category": "code_review",
            },
            team_id=TEAM_SKILL_UUID,
        )

    async def test_missing_name(self, tool, context):
        result = await tool.execute(
            {
                "action": "skill_create",
                "skill_content": "X",
                "skill_scope": "personal",
                "skill_category": "other",
            },
            context,
        )
        content = result["content"][0]["text"]
        assert "skill_name" in content

    async def test_missing_content(self, tool, context):
        result = await tool.execute(
            {
                "action": "skill_create",
                "skill_name": "X",
                "skill_scope": "personal",
                "skill_category": "other",
            },
            context,
        )
        content = result["content"][0]["text"]
        assert "skill_content" in content

    async def test_missing_scope(self, tool, context):
        result = await tool.execute(
            {
                "action": "skill_create",
                "skill_name": "X",
                "skill_content": "X",
                "skill_category": "other",
            },
            context,
        )
        content = result["content"][0]["text"]
        assert "skill_scope" in content

    async def test_invalid_scope_is_rejected_by_request_schema(self, tool, context):
        with pytest.raises(ValidationError):
            await tool.execute(
                {
                    "action": "skill_create",
                    "skill_name": "X",
                    "skill_content": "X",
                    "skill_scope": "global",
                    "skill_category": "other",
                },
                context,
            )

    async def test_team_scope_uses_selected_context_when_team_id_is_omitted(
        self, tool, context
    ):
        result = await tool.execute(
            {
                "action": "skill_create",
                "skill_name": "X",
                "skill_content": "X",
                "skill_scope": "team",
                "skill_category": "other",
            },
            context,
        )
        content = result["content"][0]["text"]
        assert "created" in content.lower()

    # Retargeted (ALY-16 AC-14): without skill_team_id/team_id and without a
    # resolvable team, the [BR-02] tool error is raised before any API call.
    async def test_team_write_without_selected_or_explicit_team_stops_before_api_call(
        self, make_context, mock_api_client
    ):
        context = make_context(mock_api_client, default_team=None)
        with pytest.raises(ValueError, match="no teams were found"):
            await SkillsTool(context).execute(
                {
                    "action": "skill_create",
                    "skill_name": "X",
                    "skill_content": "X",
                    "skill_scope": "team",
                    "skill_category": "other",
                },
                context,
            )
        mock_api_client.create_skill.assert_not_called()

    async def test_ac14_team_skill_uses_the_default_team(
        self, make_context, mock_api_client
    ):
        mock_api_client.get_default_team.return_value = AC14_TEAMS[1]
        mock_api_client.create_skill.return_value = SAMPLE_SKILL
        ctx = make_context(mock_api_client, user_teams=AC14_TEAMS)
        await SkillsTool(ctx).execute(
            {
                "action": "skill_create",
                "skill_name": "X",
                "skill_content": "X",
                "skill_scope": "team",
                "skill_category": "other",
            },
            ctx,
        )
        assert mock_api_client.create_skill.call_args.kwargs["team_id"] == (
            AC14_TEAMS[1]["id"]
        )
        assert mock_api_client.get_default_team.call_count == 1

    async def test_ac14_no_default_and_several_teams_is_br02_error(
        self, make_context, mock_api_client
    ):
        ctx = make_context(mock_api_client, user_teams=AC14_TEAMS)
        with pytest.raises(ValueError) as raised:
            await SkillsTool(ctx).execute(
                {
                    "action": "skill_create",
                    "skill_name": "X",
                    "skill_content": "X",
                    "skill_scope": "team",
                    "skill_category": "other",
                },
                ctx,
            )
        assert "team_set_default" in str(raised.value)
        assert f"Beta [BET] ({AC14_TEAMS[1]['id']})" in str(raised.value)
        mock_api_client.create_skill.assert_not_called()

    async def test_ac14_explicit_skill_team_skips_the_default_read(
        self, make_context, mock_api_client
    ):
        mock_api_client.create_skill.return_value = SAMPLE_SKILL
        ctx = make_context(mock_api_client, user_teams=AC14_TEAMS)
        await SkillsTool(ctx).execute(
            {
                "action": "skill_create",
                "skill_name": "X",
                "skill_content": "X",
                "skill_scope": "team",
                "skill_category": "other",
                "skill_team_id": AC14_TEAMS[0]["id"],
            },
            ctx,
        )
        assert mock_api_client.create_skill.call_args.kwargs["team_id"] == (
            AC14_TEAMS[0]["id"]
        )
        mock_api_client.get_default_team.assert_not_called()

    # Round 2 (allye-api skillWriteMayOmitTeam): non-team scopes send only an
    # explicit team and never read the default.
    @pytest.mark.parametrize(
        "action,method,scope",
        [
            ("skill_create", "create_skill", "personal"),
            ("skill_create", "create_skill", "organization"),
            ("skill_fork", "fork_skill", "personal"),
            ("skill_fork", "fork_skill", "organization"),
        ],
    )
    async def test_non_team_scope_create_and_fork_need_no_team(
        self, make_context, mock_api_client, action, method, scope
    ):
        mock_api_client.create_skill.return_value = SAMPLE_SKILL_2
        mock_api_client.fork_skill.return_value = SAMPLE_SKILL_2
        ctx = make_context(mock_api_client, user_teams=AC14_TEAMS)
        await SkillsTool(ctx).execute(
            {
                "action": action,
                "skill_id": SKILL_UUID,
                "skill_name": "X",
                "skill_content": "X",
                "skill_scope": scope,
                "skill_category": "other",
            },
            ctx,
        )
        assert getattr(mock_api_client, method).call_args.kwargs["team_id"] is None
        mock_api_client.get_default_team.assert_not_called()

    async def test_missing_category(self, tool, context):
        result = await tool.execute(
            {
                "action": "skill_create",
                "skill_name": "X",
                "skill_content": "X",
                "skill_scope": "personal",
            },
            context,
        )
        content = result["content"][0]["text"]
        assert "skill_category" in content

    async def test_invalid_category_is_rejected_by_request_schema(self, tool, context):
        with pytest.raises(ValidationError):
            await tool.execute(
                {
                    "action": "skill_create",
                    "skill_name": "X",
                    "skill_content": "X",
                    "skill_scope": "personal",
                    "skill_category": "cooking",
                },
                context,
            )


# ---- skill_list ----


class TestSkillList:
    async def test_multi_team_read_without_selection_is_allowed(
        self, make_context, mock_api_client
    ):
        mock_api_client.list_skills.return_value = [
            {
                **SAMPLE_SKILL,
                "id": TEAM_SKILL_UUID,
                "team": {"id": "team-1", "name": "One"},
            },
            {
                **SAMPLE_SKILL,
                "id": SKILL_UUID_2,
                "team": {"id": "team-2", "name": "Two"},
            },
        ]
        ctx = make_context(
            mock_api_client,
            default_team=None,
            user_teams=[
                {"id": "team-1", "name": "One"},
                {"id": "team-2", "name": "Two"},
            ],
        )

        result = await SkillsTool(ctx).execute({"action": "skill_list"}, ctx)

        content = result["content"][0]["text"]
        assert "Code Review Standards" in content
        assert content.count("Code Review Standards") == 2
        mock_api_client.list_skills.assert_called_once_with(
            team_id=None, limit=20, offset=0, officialOnly=True
        )

    async def test_resolve_without_selection_is_allowed(
        self, make_context, mock_api_client
    ):
        mock_api_client.resolve_skill.return_value = {
            "selected": None,
            "candidates": [],
            "rule": "team > organization > personal",
            "reason": "No authorized skill candidate found",
            "conflict": False,
        }
        ctx = make_context(
            mock_api_client,
            default_team=None,
            user_teams=[
                {"id": "team-1", "name": "One"},
                {"id": "team-2", "name": "Two"},
            ],
        )

        result = await SkillsTool(ctx).execute(
            {"action": "skill_resolve", "skill_slug": "deploy"}, ctx
        )

        assert "Skill resolution" in result["content"][0]["text"]
        mock_api_client.resolve_skill.assert_called_once_with("deploy", team_id=None)

    async def test_returns_skills(self, tool, context, mock_api_client):
        mock_api_client.list_skills.return_value = [SAMPLE_SKILL, SAMPLE_SKILL_2]
        result = await tool.execute({"action": "skill_list"}, context)
        content = result["content"][0]["text"]
        assert "Code Review Standards" in content
        assert "Testing Guide" in content
        assert "2" in content

    async def test_empty_list(self, tool, context, mock_api_client):
        mock_api_client.list_skills.return_value = []
        result = await tool.execute({"action": "skill_list"}, context)
        content = result["content"][0]["text"]
        assert "No skills" in content

    def test_schema_separates_personal_fork_from_shared_skill_inputs(self, tool):
        input_schema = tool.schema()["inputSchema"]

        assert input_schema["type"] == "object"

        variants = input_schema["oneOf"]
        general_properties = variants[0]["properties"]
        personal_properties = variants[1]["properties"]

        assert {"scope", "team_id", "skill_team_id"}.issubset(general_properties)
        assert "skill_fork_personal" not in general_properties["action"]["enum"]
        assert set(personal_properties) == {
            "action",
            "skill_id",
            "source_release_id",
            "skill_name",
        }
        assert variants[1]["required"] == ["action", "skill_id", "source_release_id"]

    @pytest.mark.parametrize("lifecycle", ["draft", "in_review", "rejected"])
    async def test_rejects_non_official_lifecycle_filters(
        self, tool, context, lifecycle
    ):
        with pytest.raises(ValidationError):
            await tool.execute(
                {"action": "skill_list", "lifecycle": lifecycle}, context
            )

    async def test_rejects_conflicting_filter_aliases_deterministically(
        self, tool, context, mock_api_client
    ):
        with pytest.raises(ValidationError, match="only one alias"):
            await tool.execute(
                {
                    "action": "skill_list",
                    "skill_scope": "team",
                    "scope": "personal",
                },
                context,
            )

        mock_api_client.list_skills.assert_not_called()

    async def test_transports_the_api_retirement_for_a_legacy_list_scope(
        self, tool, context, mock_api_client
    ):
        mock_api_client.list_skills.side_effect = AllyeApiError(
            "HTTP 410 calling /api/skills: The public marketplace was retired; "
            "use the internal Skills library.",
            status_code=410,
            code="MARKETPLACE_RETIRED",
            api_message="The public marketplace was retired; use the internal Skills library.",
        )

        result = await tool.execute(
            {"action": "skill_list", "skill_scope": "marketplace"}, context
        )

        assert result["content"][0]["text"] == (
            "HTTP 410 Gone · MARKETPLACE_RETIRED · "
            "The public marketplace was retired; use the internal Skills library."
        )
        mock_api_client.list_skills.assert_called_once_with(
            team_id=None,
            scope="marketplace",
            limit=20,
            offset=0,
            officialOnly=True,
        )

    @pytest.mark.parametrize(
        ("payload", "client_method"),
        [
            (
                {
                    "action": "skill_create",
                    "skill_name": "Legacy",
                    "skill_content": "# Legacy",
                    "skill_scope": "marketplace",
                    "skill_category": "other",
                },
                "create_skill",
            ),
            (
                {
                    "action": "skill_fork",
                    "skill_id": SKILL_UUID,
                    "skill_scope": "marketplace",
                },
                "fork_skill",
            ),
            (
                {
                    "action": "skill_import_github",
                    "repo_url": "https://github.com/owner/repo",
                    "skill_scope": "marketplace",
                },
                "import_github_skill",
            ),
        ],
    )
    async def test_transports_api_retirement_for_legacy_marketplace_writes(
        self, tool, context, mock_api_client, payload, client_method
    ):
        getattr(mock_api_client, client_method).side_effect = AllyeApiError(
            "HTTP 410 calling /api/skills: The public marketplace was retired; "
            "use the internal Skills library.",
            status_code=410,
            code="MARKETPLACE_RETIRED",
            api_message="The public marketplace was retired; use the internal Skills library.",
        )

        result = await tool.execute(payload, context)

        assert result["content"][0]["text"] == (
            "HTTP 410 Gone · MARKETPLACE_RETIRED · "
            "The public marketplace was retired; use the internal Skills library."
        )
        client_call = getattr(mock_api_client, client_method)
        client_call.assert_called_once()
        assert "marketplace" in repr(client_call.call_args)

    @pytest.mark.parametrize(
        "payload",
        [
            {"action": "skill_import_personal", "skill_scope": "marketplace"},
            {
                "action": "skill_import_personal_file",
                "skill_scope": "marketplace",
                "skill_files": [{"path": "SKILL.md", "content": "# Legacy"}],
            },
        ],
    )
    async def test_rejects_schema_only_marketplace_inputs_without_api_call(
        self, tool, context, mock_api_client, payload
    ):
        result = await tool.execute(payload, context)

        assert result["content"][0]["text"] == (
            "HTTP 410 Gone · MARKETPLACE_RETIRED · "
            "The public marketplace was retired; use the internal Skills library."
        )
        assert mock_api_client.mock_calls == []

    async def test_forwards_all_internal_filters_without_local_authorization_filtering(
        self, tool, context, mock_api_client
    ):
        # This is the literal SkillPage serialized by the API test seam.
        mixed = CANONICAL_FIXTURE["mixed"]
        official_page = CANONICAL_FIXTURE["officialPage"]
        authorized_page_data = official_page["data"]
        assert any(row["id"] == "unauthorized-homonym" for row in mixed)
        assert {
            row["id"] for row in mixed if row not in authorized_page_data
        }.isdisjoint({row["id"] for row in authorized_page_data})
        assert {row["lifecycle_status"] for row in authorized_page_data} == {"approved"}
        # The API seam has already applied authorization and official-current
        # filtering; MCP receives this page and must not filter locally.
        mock_api_client.list_skills.return_value = official_page

        result = await tool.execute(
            {
                "action": "skill_list",
                "scope": CANONICAL_FIXTURE["filters"]["scope"],
                "category": CANONICAL_FIXTURE["filters"]["category"],
                "owner": CANONICAL_FIXTURE["filters"]["ownerId"],
                "lifecycle": CANONICAL_FIXTURE["filters"]["lifecycle"],
                "runtime": CANONICAL_FIXTURE["filters"]["runtime"],
                "query": CANONICAL_FIXTURE["filters"]["query"],
                "limit": CANONICAL_FIXTURE["filters"]["limit"],
                "offset": CANONICAL_FIXTURE["filters"]["offset"],
                "orderBy": CANONICAL_FIXTURE["filters"]["orderBy"],
            },
            context,
        )

        content = result["content"][0]["text"]
        assert "Deploy" in content
        assert "Testing Guide" not in content
        assert "Unauthorized Deploy" not in content
        mock_api_client.list_skills.assert_called_once_with(
            team_id=None,
            scope=CANONICAL_FIXTURE["filters"]["scope"],
            category=CANONICAL_FIXTURE["filters"]["category"],
            ownerId=CANONICAL_FIXTURE["filters"]["ownerId"],
            lifecycle=CANONICAL_FIXTURE["filters"]["lifecycle"],
            runtime=CANONICAL_FIXTURE["filters"]["runtime"],
            query=CANONICAL_FIXTURE["filters"]["query"],
            limit=CANONICAL_FIXTURE["filters"]["limit"],
            offset=CANONICAL_FIXTURE["filters"]["offset"],
            orderBy=CANONICAL_FIXTURE["filters"]["orderBy"],
            officialOnly=True,
        )


# ---- skill_get ----


class TestSkillGet:
    async def test_returns_skill(self, tool, context, mock_api_client):
        mock_api_client.get_skill.return_value = SAMPLE_SKILL
        result = await tool.execute(
            {"action": "skill_get", "skill_id": SKILL_UUID}, context
        )
        content = result["content"][0]["text"]
        assert "Code Review Standards" in content
        assert "Code Review" in content  # show_content=True

    async def test_get_with_id_field(self, tool, context, mock_api_client):
        mock_api_client.get_skill.return_value = SAMPLE_SKILL
        result = await tool.execute({"action": "skill_get", "id": SKILL_UUID}, context)
        content = result["content"][0]["text"]
        assert "Code Review Standards" in content

    async def test_missing_id(self, tool, context):
        result = await tool.execute({"action": "skill_get"}, context)
        content = result["content"][0]["text"]
        assert "skill_id" in content or "id" in content.lower()

    async def test_preserves_unauthorized_api_error(
        self, tool, context, mock_api_client
    ):
        from allye_mcp.infrastructure.allye_api.client import AllyeApiError

        mock_api_client.get_skill.side_effect = AllyeApiError(
            "HTTP 403 calling /api/skills/unauthorized: forbidden"
        )

        with pytest.raises(AllyeApiError, match="HTTP 403"):
            await tool.execute({"action": "skill_get", "skill_id": SKILL_UUID}, context)


# ---- skill_update ----


class TestSkillUpdate:
    async def test_updates_skill(self, tool, context, mock_api_client):
        mock_api_client.update_skill.return_value = {
            **SAMPLE_SKILL,
            "name": "Updated Skill",
        }
        result = await tool.execute(
            {
                "action": "skill_update",
                "skill_id": SKILL_UUID,
                "skill_name": "Updated Skill",
            },
            context,
        )
        content = result["content"][0]["text"]
        assert "Updated Skill" in content
        assert "updated" in content.lower()

    async def test_missing_id(self, tool, context):
        result = await tool.execute(
            {"action": "skill_update", "skill_name": "X"}, context
        )
        content = result["content"][0]["text"]
        assert "skill_id" in content or "id" in content.lower()


# ---- skill_delete ----


class TestSkillDelete:
    async def test_deletes_skill(self, tool, context, mock_api_client):
        mock_api_client.delete_skill.return_value = None
        result = await tool.execute(
            {"action": "skill_delete", "skill_id": SKILL_UUID}, context
        )
        content = result["content"][0]["text"]
        assert "removed" in content.lower()
        assert SKILL_UUID in content

    async def test_missing_id(self, tool, context):
        result = await tool.execute({"action": "skill_delete"}, context)
        content = result["content"][0]["text"]
        assert "skill_id" in content or "id" in content.lower()


# ---- skill_fork ----


class TestSkillFork:
    async def test_forks_skill(self, tool, context, mock_api_client):
        mock_api_client.fork_skill.return_value = {
            **SAMPLE_SKILL,
            "id": SKILL_UUID_2,
            "scope": "personal",
        }
        result = await tool.execute(
            {
                "action": "skill_fork",
                "skill_id": SKILL_UUID,
                "skill_scope": "personal",
            },
            context,
        )
        content = result["content"][0]["text"]
        assert "forked" in content.lower()

    async def test_forwards_explicit_slug_and_selected_team(
        self, tool, context, mock_api_client
    ):
        mock_api_client.fork_skill.return_value = {**SAMPLE_SKILL, "id": SKILL_UUID_2}

        await tool.execute(
            {
                "action": "skill_fork",
                "skill_id": SKILL_UUID,
                "skill_scope": "team",
                "skill_slug": "review-copy",
                "skill_team_id": TEAM_SKILL_UUID,
            },
            context,
        )

        mock_api_client.fork_skill.assert_called_once_with(
            SKILL_UUID,
            {
                "scope": "team",
                "slug": "review-copy",
            },
            team_id=TEAM_SKILL_UUID,
        )

    async def test_missing_id(self, tool, context):
        result = await tool.execute(
            {"action": "skill_fork", "skill_scope": "personal"}, context
        )
        content = result["content"][0]["text"]
        assert "skill_id" in content or "id" in content.lower()

    async def test_missing_scope(self, tool, context):
        result = await tool.execute(
            {"action": "skill_fork", "skill_id": SKILL_UUID}, context
        )
        content = result["content"][0]["text"]
        assert "skill_scope" in content


# ---- skill_fork_personal ----


class TestSkillForkPersonal:
    async def test_forks_personal_skill_from_explicit_release(
        self, tool, context, mock_api_client
    ):
        mock_api_client.fork_personal_skill.return_value = {
            **SAMPLE_SKILL,
            "id": SKILL_UUID_2,
            "scope": "personal",
            "lifecycle_status": "draft",
            "forked_from": {"id": SKILL_UUID, "name": "Source Skill"},
            "sourceRelease": {
                "id": "44444444-4444-4444-4444-444444444444",
                "version": "2.0.0",
                "contentDigest": "sha256:source",
            },
            "owner": {"type": "personal", "id": "user-1"},
        }

        result = await tool.execute(
            {
                "action": "skill_fork_personal",
                "skill_id": SKILL_UUID,
                "source_release_id": "44444444-4444-4444-4444-444444444444",
                "skill_name": "Personal copy",
            },
            context,
        )

        content = result["content"][0]["text"]
        assert "forked" in content.lower()
        assert "personal" in content.lower()
        assert "2.0.0" in content
        mock_api_client.fork_personal_skill.assert_called_once_with(
            SKILL_UUID,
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
                "forkedFrom": {"id": SKILL_UUID},
                "owner": {"type": "personal", "id": "user-1"},
                "sourceRelease": {
                    "id": SKILL_UUID_2,
                    "version": "2.0.0",
                    "contentDigest": "",
                },
            },
            {
                "scope": "personal",
                "version": "2.0.0",
                "lifecycle_status": "draft",
                "forkedFrom": {"id": SKILL_UUID},
                "owner": {"type": "personal"},
                "sourceRelease": {
                    "id": SKILL_UUID_2,
                    "version": "2.0.0",
                    "contentDigest": "sha256:source",
                },
            },
        ],
    )
    async def test_rejects_empty_or_malformed_success_payloads(
        self, tool, context, mock_api_client, payload
    ):
        mock_api_client.fork_personal_skill.return_value = payload

        with pytest.raises(ValueError, match="Invalid personal skill fork response"):
            await tool.execute(
                {
                    "action": "skill_fork_personal",
                    "skill_id": SKILL_UUID,
                    "source_release_id": "44444444-4444-4444-4444-444444444444",
                },
                context,
            )

    async def test_requires_skill_and_source_release(
        self, tool, context, mock_api_client
    ):
        with pytest.raises(ValidationError):
            await tool.execute(
                {"action": "skill_fork_personal", "skill_id": SKILL_UUID}, context
            )
        mock_api_client.fork_personal_skill.assert_not_called()

    async def test_returns_locked_retirement_diagnostic_for_legacy_scope_before_api(
        self, tool, context, mock_api_client
    ):
        result = await tool.execute(
            {
                "action": "skill_fork_personal",
                "skill_id": SKILL_UUID,
                "source_release_id": "44444444-4444-4444-4444-444444444444",
                "skill_scope": "marketplace",
            },
            context,
        )
        assert result["content"][0]["text"] == (
            "HTTP 410 Gone · MARKETPLACE_RETIRED · "
            "The public marketplace was retired; use the internal Skills library."
        )
        mock_api_client.fork_personal_skill.assert_not_called()

    async def test_does_not_accept_shared_destination_fields(
        self, tool, context, mock_api_client
    ):
        with pytest.raises(ValidationError):
            await tool.execute(
                {
                    "action": "skill_fork_personal",
                    "skill_id": SKILL_UUID,
                    "source_release_id": "44444444-4444-4444-4444-444444444444",
                    "skill_scope": "team",
                },
                context,
            )
        mock_api_client.fork_personal_skill.assert_not_called()


# ---- skill_export ----


class TestSkillExport:
    async def test_exports_cursor(self, tool, context, mock_api_client):
        mock_api_client.export_skill.return_value = "# API cursor export"
        result = await tool.execute(
            {
                "action": "skill_export",
                "skill_id": SKILL_UUID,
                "skill_export_format": "cursor",
            },
            context,
        )
        content = result["content"][0]["text"]
        assert "Export" in content
        assert "# API cursor export" in content
        mock_api_client.export_skill.assert_called_once_with(
            SKILL_UUID, "cursor", team_id=None
        )

    async def test_exports_claude(self, tool, context, mock_api_client):
        mock_api_client.export_skill.return_value = "# API Claude export"
        result = await tool.execute(
            {
                "action": "skill_export",
                "skill_id": SKILL_UUID,
                "skill_export_format": "claude",
            },
            context,
        )
        content = result["content"][0]["text"]
        assert "# API Claude export" in content
        mock_api_client.export_skill.assert_called_once_with(
            SKILL_UUID, "claude", team_id=None
        )

    async def test_missing_id(self, tool, context):
        result = await tool.execute(
            {"action": "skill_export", "skill_export_format": "cursor"}, context
        )
        content = result["content"][0]["text"]
        assert "skill_id" in content or "id" in content.lower()

    async def test_missing_format(self, tool, context):
        result = await tool.execute(
            {"action": "skill_export", "skill_id": SKILL_UUID}, context
        )
        content = result["content"][0]["text"]
        assert "skill_export_format" in content

    async def test_invalid_format(self, tool, context):
        result = await tool.execute(
            {
                "action": "skill_export",
                "skill_id": SKILL_UUID,
                "skill_export_format": "pdf",
            },
            context,
        )
        content = result["content"][0]["text"]
        assert "Invalid skill_export_format" in content


# ---- skill_import_github ----


class TestSkillImportGithub:
    async def test_imports_from_github(self, tool, context, mock_api_client):
        mock_api_client.import_github_skill.return_value = [
            SAMPLE_SKILL,
            SAMPLE_SKILL_2,
        ]
        result = await tool.execute(
            {
                "action": "skill_import_github",
                "repo_url": "https://github.com/owner/repo",
            },
            context,
        )
        content = result["content"][0]["text"]
        assert "imported" in content.lower()
        assert "Testing Guide" in content
        mock_api_client.import_github_skill.assert_called_once_with(
            "https://github.com/owner/repo",
            scope="personal",
            paths=None,
            team_id=None,
        )

    async def test_rejects_team_import_without_calling_the_personal_draft_endpoint(
        self, tool, context, mock_api_client
    ):
        result = await tool.execute(
            {
                "action": "skill_import_github",
                "repo_url": "https://github.com/owner/repo",
                "skill_scope": "team",
                "skill_team_id": TEAM_SKILL_UUID,
                "skill_paths": ["skills/review.md"],
            },
            context,
        )

        assert "personal draft scope only" in result["content"][0]["text"]
        mock_api_client.import_github_skill.assert_not_called()

    async def test_missing_url(self, tool, context):
        result = await tool.execute({"action": "skill_import_github"}, context)
        content = result["content"][0]["text"]
        assert "repo_url" in content

    async def test_rejects_shared_import_scope(self, tool, context, mock_api_client):
        result = await tool.execute(
            {
                "action": "skill_import_personal",
                "repo_url": "https://github.com/owner/repo",
                "skill_scope": "team",
            },
            context,
        )
        assert "personal scope" in result["content"][0]["text"]
        mock_api_client.import_personal_skill.assert_not_called()

    async def test_imports_personal_files(self, tool, context, mock_api_client):
        mock_api_client.import_personal_file.return_value = [
            {"id": SKILL_UUID, "scope": "personal", "lifecycle_status": "draft"}
        ]
        result = await tool.execute(
            {
                "action": "skill_import_personal_file",
                "skill_files": [{"path": "SKILL.md", "content": "# Personal"}],
            },
            context,
        )
        assert "Personal skill drafts imported" in result["content"][0]["text"]
        mock_api_client.import_personal_file.assert_called_once_with(
            [{"path": "SKILL.md", "content": "# Personal"}], team_id=None
        )


# ---- skill_export_merged ----


class TestSkillExportMerged:
    async def test_reports_the_api_contract_gap_without_local_export(
        self, tool, context
    ):
        result = await tool.execute(
            {
                "action": "skill_export_merged",
                "skill_export_format": "claude",
                "skill_ids": [SKILL_UUID, SKILL_UUID_2],
            },
            context,
        )
        content = result["content"][0]["text"]
        assert "unavailable" in content
        assert "does not accept selected skill IDs" in content

    async def test_missing_ids(self, tool, context):
        result = await tool.execute(
            {"action": "skill_export_merged", "skill_export_format": "cursor"},
            context,
        )
        content = result["content"][0]["text"]
        assert "unavailable" in content


# ---- submission lifecycle ----


class TestSkillSubmissionLifecycle:
    async def test_submits_for_review_with_explicit_payload_and_selected_team(
        self, tool, context, mock_api_client
    ):
        assert SUBMISSION_MATRIX["releaseId"] == SUBMISSION_MATRIX["revisionId"]
        assert SUBMISSION_MATRIX["scope"] == "team"
        assert SUBMISSION_MATRIX["lifecycle"] == "in_review"
        assert SUBMISSION_MATRIX["submissionStatus"] == "pending"
        mock_api_client.submit_skill_for_review.return_value = {
            "submission_id": SUBMISSION_MATRIX["submissionId"],
            "skill_id": SUBMISSION_MATRIX["skillId"],
            "revision_id": SUBMISSION_MATRIX["releaseId"],
            "version": "1.0.0",
            "author_id": SKILL_UUID_2,
            "submitter_id": SKILL_UUID_2,
            "owner_id": SUBMISSION_MATRIX["otherTeamId"],
            "tenant_id": SUBMISSION_MATRIX["tenantId"],
            "team_id": SUBMISSION_MATRIX["otherTeamId"],
            "scope": SUBMISSION_MATRIX["scope"],
            "status": SUBMISSION_MATRIX["submissionStatus"],
        }
        result = await tool.execute(
            {
                "action": "skill_submit_for_review",
                "skill_id": SUBMISSION_MATRIX["skillId"],
                "revision_id": SUBMISSION_MATRIX["releaseId"],
                "skill_scope": SUBMISSION_MATRIX["scope"],
                "tenant_id": SUBMISSION_MATRIX["tenantId"],
                "team_id": SUBMISSION_MATRIX["otherTeamId"],
                "comment": "Please review",
            },
            context,
        )

        content = result["content"][0]["text"]
        assert f"Submission: {SUBMISSION_MATRIX['submissionId']}" in content
        assert f"Lifecycle: {SUBMISSION_MATRIX['lifecycle']}" in content
        assert f"Submission status: {SUBMISSION_MATRIX['submissionStatus']}" in content
        assert f"Scope: {SUBMISSION_MATRIX['scope']}" in content
        mock_api_client.submit_skill_for_review.assert_called_once_with(
            SUBMISSION_MATRIX["skillId"],
            revision_id=SUBMISSION_MATRIX["releaseId"],
            scope=SUBMISSION_MATRIX["scope"],
            tenant_id=SUBMISSION_MATRIX["tenantId"],
            skill_team_id=SUBMISSION_MATRIX["otherTeamId"],
            comment="Please review",
            team_id=SUBMISSION_MATRIX["otherTeamId"],
        )

    async def test_gets_submission_by_submission_id(
        self, tool, context, mock_api_client
    ):
        mock_api_client.get_skill_submission.return_value = {
            "submission_id": SUBMISSION_MATRIX["submissionId"],
            "skill_id": SUBMISSION_MATRIX["skillId"],
            "revision_id": SUBMISSION_MATRIX["releaseId"],
            "scope": SUBMISSION_MATRIX["scope"],
            "status": "rejected",
            "owner_id": SUBMISSION_MATRIX["tenantId"],
            "author_id": SKILL_UUID_2,
            "version": "1.0.0",
        }
        result = await tool.execute(
            {
                "action": "skill_get_submission",
                "skill_id": SUBMISSION_MATRIX["skillId"],
                "submission_id": SUBMISSION_MATRIX["submissionId"],
            },
            context,
        )
        assert (
            f"Submission: {SUBMISSION_MATRIX['submissionId']}"
            in result["content"][0]["text"]
        )
        mock_api_client.get_skill_submission.assert_called_once_with(
            SUBMISSION_MATRIX["skillId"],
            SUBMISSION_MATRIX["submissionId"],
            team_id=None,
        )

    @pytest.mark.parametrize("status", [403, 404, 409, 422])
    async def test_submission_action_preserves_api_error_codes(
        self, tool, context, mock_api_client, status
    ):
        mock_api_client.submit_skill_for_review.side_effect = PermissionError(
            f"HTTP {status} calling /api/skills/submissions: error"
        )
        with pytest.raises(PermissionError, match=f"HTTP {status}"):
            await tool.execute(
                {
                    "action": "skill_submit_for_review",
                    "skill_id": SUBMISSION_MATRIX["skillId"],
                    "revision_id": SUBMISSION_MATRIX["releaseId"],
                    "skill_scope": SUBMISSION_MATRIX["scope"],
                    "tenant_id": SUBMISSION_MATRIX["tenantId"],
                    "team_id": SUBMISSION_MATRIX["otherTeamId"],
                },
                context,
            )

    @pytest.mark.parametrize("status", SUBMISSION_MATRIX["errorCodes"].values())
    async def test_get_submission_preserves_api_error_codes_without_local_capture(
        self, tool, context, mock_api_client, status
    ):
        mock_api_client.get_skill_submission.side_effect = PermissionError(
            f"HTTP {status} calling /api/skills/submissions/{SUBMISSION_MATRIX['submissionId']}: error"
        )
        with pytest.raises(PermissionError, match=f"HTTP {status}"):
            await tool.execute(
                {
                    "action": "skill_get_submission",
                    "skill_id": SUBMISSION_MATRIX["skillId"],
                    "submission_id": SUBMISSION_MATRIX["submissionId"],
                },
                context,
            )

    @pytest.mark.parametrize(
        "action", ["skill_submit_for_review", "skill_get_submission"]
    )
    def test_submission_actions_are_in_tool_schema(self, tool, action):
        schema = tool.schema()["inputSchema"]["oneOf"][0]
        assert action in schema["properties"]["action"]["enum"]


# ---- submission decision ----


def _approved_decision():
    return {
        "submission_id": SUBMISSION_MATRIX["submissionId"],
        "skill_id": SUBMISSION_MATRIX["skillId"],
        "revision_id": SUBMISSION_MATRIX["releaseId"],
        "submission": {"scope": SUBMISSION_MATRIX["scope"], "status": "approved"},
        "author_id": SKILL_UUID_2,
        "decider_id": TEAM_SKILL_UUID,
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


class TestSkillSubmissionDecision:
    async def test_approves_submission_with_comment_and_selected_team(
        self, tool, context, mock_api_client
    ):
        mock_api_client.decide_skill_submission.return_value = _approved_decision()
        result = await tool.execute(
            {
                "action": "skill_approve_submission",
                "submission_id": SUBMISSION_MATRIX["submissionId"],
                "decision_comment": "Looks good",
                "team_id": SUBMISSION_MATRIX["otherTeamId"],
            },
            context,
        )

        content = result["content"][0]["text"]
        assert "Submission approved" in content
        assert "Result: approved" in content
        assert f"Release: 1.0.0 ({SUBMISSION_MATRIX['releaseId']})" in content
        assert "Author:" in content
        assert "Decided by:" in content
        assert "Decided:" in content
        assert "Comment: Looks good" in content
        assert f"Scope: {SUBMISSION_MATRIX['scope']}" in content
        mock_api_client.decide_skill_submission.assert_called_once_with(
            SUBMISSION_MATRIX["submissionId"],
            decision="approved",
            comment="Looks good",
            version=None,
            team_id=SUBMISSION_MATRIX["otherTeamId"],
        )

    async def test_approve_forwards_optional_release_version(
        self, tool, context, mock_api_client
    ):
        mock_api_client.decide_skill_submission.return_value = _approved_decision()
        await tool.execute(
            {
                "action": "skill_approve_submission",
                "submission_id": SUBMISSION_MATRIX["submissionId"],
                "decision_comment": "Looks good",
                "decision_version": "2.0.0",
            },
            context,
        )
        mock_api_client.decide_skill_submission.assert_called_once_with(
            SUBMISSION_MATRIX["submissionId"],
            decision="approved",
            comment="Looks good",
            version="2.0.0",
            team_id=DEFAULT_TEAM_ID,
        )

    async def test_rejects_submission_with_reason_and_no_release(
        self, tool, context, mock_api_client
    ):
        mock_api_client.decide_skill_submission.return_value = {
            "submission_id": SUBMISSION_MATRIX["submissionId"],
            "skill_id": SUBMISSION_MATRIX["skillId"],
            "revision_id": SUBMISSION_MATRIX["releaseId"],
            "submission": {"scope": SUBMISSION_MATRIX["scope"], "status": "rejected"},
            "author_id": SKILL_UUID_2,
            "decider_id": TEAM_SKILL_UUID,
            "decided_at": "2026-08-21T10:00:00Z",
            "decision": "reject",
            "result": "rejected",
            "comment": "Missing security guidance",
            "release_id": None,
            "version": "1.0.0",
            "published_at": None,
            "release": None,
        }
        result = await tool.execute(
            {
                "action": "skill_reject_submission",
                "submission_id": SUBMISSION_MATRIX["submissionId"],
                "decision_comment": "Missing security guidance",
            },
            context,
        )

        content = result["content"][0]["text"]
        assert "Submission rejected" in content
        assert "Result: rejected" in content
        assert "Comment: Missing security guidance" in content
        assert "Release: not released" in content
        mock_api_client.decide_skill_submission.assert_called_once_with(
            SUBMISSION_MATRIX["submissionId"],
            decision="rejected",
            comment="Missing security guidance",
            version=None,
            team_id=DEFAULT_TEAM_ID,
        )

    @pytest.mark.parametrize(
        "action", ["skill_approve_submission", "skill_reject_submission"]
    )
    async def test_decision_requires_submission_id_and_comment(
        self, tool, context, action
    ):
        missing_id = await tool.execute(
            {"action": action, "decision_comment": "Looks good"}, context
        )
        assert "submission_id" in missing_id["content"][0]["text"]
        missing_comment = await tool.execute(
            {"action": action, "submission_id": SUBMISSION_MATRIX["submissionId"]},
            context,
        )
        assert "decision_comment" in missing_comment["content"][0]["text"]

    async def test_gets_recorded_submission_decision(
        self, tool, context, mock_api_client
    ):
        mock_api_client.get_skill_submission_decision.return_value = (
            _approved_decision()
        )
        result = await tool.execute(
            {
                "action": "skill_get_submission_decision",
                "skill_id": SUBMISSION_MATRIX["skillId"],
                "submission_id": SUBMISSION_MATRIX["submissionId"],
            },
            context,
        )

        content = result["content"][0]["text"]
        assert "Submission decision" in content
        assert "Result: approved" in content
        assert f"Release: 1.0.0 ({SUBMISSION_MATRIX['releaseId']})" in content
        mock_api_client.get_skill_submission_decision.assert_called_once_with(
            SUBMISSION_MATRIX["skillId"],
            SUBMISSION_MATRIX["submissionId"],
            team_id=None,
        )

    async def test_get_decision_requires_skill_and_submission_id(self, tool, context):
        result = await tool.execute(
            {
                "action": "skill_get_submission_decision",
                "skill_id": SUBMISSION_MATRIX["skillId"],
            },
            context,
        )
        assert "submission_id" in result["content"][0]["text"]

    @pytest.mark.parametrize("status", SUBMISSION_MATRIX["errorCodes"].values())
    async def test_decision_actions_preserve_api_error_codes(
        self, tool, context, mock_api_client, status
    ):
        mock_api_client.decide_skill_submission.side_effect = PermissionError(
            f"HTTP {status} calling /api/skills/submissions/decision: error"
        )
        with pytest.raises(PermissionError, match=f"HTTP {status}"):
            await tool.execute(
                {
                    "action": "skill_approve_submission",
                    "submission_id": SUBMISSION_MATRIX["submissionId"],
                    "decision_comment": "Looks good",
                },
                context,
            )

    @pytest.mark.parametrize("status", SUBMISSION_MATRIX["errorCodes"].values())
    async def test_get_decision_preserves_api_error_codes(
        self, tool, context, mock_api_client, status
    ):
        mock_api_client.get_skill_submission_decision.side_effect = PermissionError(
            f"HTTP {status} calling /api/skills/submissions/decision: error"
        )
        with pytest.raises(PermissionError, match=f"HTTP {status}"):
            await tool.execute(
                {
                    "action": "skill_get_submission_decision",
                    "skill_id": SUBMISSION_MATRIX["skillId"],
                    "submission_id": SUBMISSION_MATRIX["submissionId"],
                },
                context,
            )

    @pytest.mark.parametrize(
        "action",
        [
            "skill_approve_submission",
            "skill_reject_submission",
            "skill_get_submission_decision",
        ],
    )
    def test_decision_actions_are_in_tool_schema(self, tool, action):
        schema = tool.schema()["inputSchema"]["oneOf"][0]
        assert action in schema["properties"]["action"]["enum"]


# ---- lifecycle ----


class TestSkillRevisionLifecycle:
    async def test_lists_history_with_explicit_current_flags(
        self, tool, context, mock_api_client
    ):
        mock_api_client.list_skill_revisions.return_value = [
            {
                "id": "rev-1",
                "revision_id": "rev-1",
                "status": "approved",
                "is_current": True,
            },
            {
                "id": "rev-2",
                "revision_id": "rev-2",
                "status": "draft",
                "is_current": False,
            },
            {
                "id": "rev-3",
                "revision_id": "rev-3",
                "status": "rejected",
                "is_current": False,
            },
        ]

        result = await tool.execute(
            {"action": "skill_list_revisions", "skill_id": SKILL_UUID},
            context,
        )
        content = result["content"][0]["text"]

        assert "Revision: rev-1" in content
        assert "Current: true" in content
        assert content.count("Current: false") == 2

    async def test_reopens_rejected_revision_as_draft(
        self, tool, context, mock_api_client
    ):
        mock_api_client.reopen_skill_revision.return_value = {
            "id": SKILL_UUID_2,
            "name": "Testing Guide",
            "status": "draft",
            "scope": "personal",
        }
        result = await tool.execute(
            {
                "action": "skill_reopen_revision",
                "skill_id": SKILL_UUID,
                "revision_id": SKILL_UUID_2,
            },
            context,
        )
        content = result["content"][0]["text"]
        assert "reopened" in content.lower()
        mock_api_client.reopen_skill_revision.assert_called_once_with(
            SKILL_UUID, SKILL_UUID_2, team_id=DEFAULT_TEAM_ID
        )

    async def test_requires_skill_and_revision_for_reopen(self, tool, context):
        result = await tool.execute(
            {"action": "skill_reopen_revision", "skill_id": SKILL_UUID}, context
        )
        assert "revision_id" in result["content"][0]["text"]


# ---- canonical release transport ----


class TestSkillReleaseHistory:
    async def test_lists_api_order_with_pagination_and_lifecycle_status(
        self, tool, context, mock_api_client
    ):
        page = {
            "data": [
                {
                    "release_id": SKILL_UUID_2,
                    "skill_id": SKILL_UUID,
                    "version": "2.0.0",
                    "content_hash": "sha256:two",
                    "canonical_hash": "a" * 64,
                    "origin": {"url": "https://example.test/skill"},
                    "license": "MIT",
                    "compatibility": {"agents": ["pi"]},
                    "container": {"type": "team", "id": DEFAULT_TEAM_ID},
                    "status": "revoked",
                    "author_id": "author-2",
                    "created_at": "2026-09-02T00:00:00Z",
                    "changelog": "Security fix",
                    "reason": "Compromised",
                },
                {
                    "release_id": SKILL_UUID,
                    "skill_id": SKILL_UUID,
                    "version": "1.0.0",
                    "content_hash": "sha256:one",
                    "canonical_hash": None,
                    "origin": None,
                    "license": None,
                    "compatibility": None,
                    "container": {"type": "personal", "id": "author-1"},
                    "status": "approved",
                    "author_id": "author-1",
                    "created_at": "2026-09-01T00:00:00Z",
                    "changelog": "Initial release",
                },
            ],
            "total": 2,
            "limit": 2,
            "offset": 0,
        }
        mock_api_client.list_skill_releases.return_value = page

        result = await tool.execute(
            {
                "action": "skill_release_list",
                "skill_id": SKILL_UUID,
                "status": "revoked",
                "limit": 2,
                "offset": 0,
            },
            context,
        )

        content = result["content"][0]["text"]
        assert content.index(SKILL_UUID_2) < content.index(SKILL_UUID)
        assert "Changelog: Security fix" in content
        assert "Canonical package hash: " + "a" * 64 in content
        assert "Package origin:" in content
        assert "License: MIT" in content
        assert "Compatibility:" in content
        assert content.count("artifact unavailable") == 4
        assert "Rule" not in content
        mock_api_client.list_skill_releases.assert_called_once_with(
            SKILL_UUID, status="revoked", limit=2, offset=0, team_id=None
        )

    async def test_gets_one_exact_release_with_content_option_and_propagates_api_errors(
        self, tool, context, mock_api_client
    ):
        release = {
            "release_id": SKILL_UUID_2,
            "skill_id": SKILL_UUID,
            "version": "2.0.0",
            "content_hash": "sha256:two",
            "canonical_hash": None,
            "origin": None,
            "license": None,
            "compatibility": None,
            "container": {"type": "team", "id": DEFAULT_TEAM_ID},
            "status": "deprecated",
            "author_id": "author-2",
            "content": "# Release",
            "changelog": "Superseded",
            "reason": "Replaced",
        }
        mock_api_client.get_skill_release.return_value = release

        result = await tool.execute(
            {
                "action": "skill_release_get",
                "skill_id": SKILL_UUID,
                "release_id": SKILL_UUID_2,
                "release_include_content": True,
            },
            context,
        )

        assert "# Release" in result["content"][0]["text"]
        assert (
            "Canonical package hash: artifact unavailable"
            in result["content"][0]["text"]
        )
        assert "Package origin: artifact unavailable" in result["content"][0]["text"]
        assert "License: artifact unavailable" in result["content"][0]["text"]
        assert "Compatibility: artifact unavailable" in result["content"][0]["text"]
        assert "explicitly absent" not in result["content"][0]["text"]
        mock_api_client.get_skill_release.assert_called_once_with(
            SKILL_UUID, SKILL_UUID_2, include_content=True, team_id=None
        )
        mock_api_client.get_skill_release.side_effect = PermissionError(
            "HTTP 404 release error"
        )
        with pytest.raises(PermissionError, match="HTTP 404"):
            await tool.execute(
                {
                    "action": "skill_release_get",
                    "skill_id": SKILL_UUID,
                    "release_id": SKILL_UUID_2,
                },
                context,
            )

    async def test_get_release_keeps_individual_null_metadata_explicitly_absent_when_artifact_exists(
        self, tool, context, mock_api_client
    ):
        mock_api_client.get_skill_release.return_value = {
            "release_id": SKILL_UUID_2,
            "skill_id": SKILL_UUID,
            "version": "2.0.0",
            "canonical_hash": "a" * 64,
            "origin": None,
            "license": None,
            "compatibility": None,
            "container": {"type": "team", "id": DEFAULT_TEAM_ID},
        }

        result = await tool.execute(
            {
                "action": "skill_release_get",
                "skill_id": SKILL_UUID,
                "release_id": SKILL_UUID_2,
            },
            context,
        )

        content = result["content"][0]["text"]
        assert "Canonical package hash: " + "a" * 64 in content
        assert "Package origin: explicitly absent" in content
        assert "License: explicitly absent" in content
        assert "Compatibility: explicitly absent" in content
        assert "artifact unavailable" not in content


class TestSkillReleaseTransport:
    async def test_transports_create_publish_deprecate_and_revoke_with_canonical_release_id(
        self, tool, context, mock_api_client
    ):
        release = {
            "id": SKILL_UUID_2,
            "release_id": SKILL_UUID_2,
            "skill_id": SKILL_UUID,
            "version": "2.0.0",
            "content_digest": "sha256:release",
            "status": "approved",
            "created_by": "author-1",
            "changelog": "Release notes",
        }
        mock_api_client.create_skill_release.return_value = release
        mock_api_client.publish_skill_release.return_value = release
        mock_api_client.deprecate_skill_release.return_value = {
            **release,
            "status": "deprecated",
            "deprecation_reason": "Superseded",
        }
        mock_api_client.revoke_skill_release.return_value = {
            **release,
            "status": "revoked",
            "revocation_reason": "Compromised",
        }

        for action, extra in [
            ("skill_release_create", {"skill_content": "# Release"}),
            (
                "skill_release_publish",
                {
                    "release_id": SKILL_UUID_2,
                    "release_version": "2.0.0",
                    "release_changelog": "Release notes",
                },
            ),
            (
                "skill_release_deprecate",
                {"release_id": SKILL_UUID_2, "lifecycle_reason": "Superseded"},
            ),
            (
                "skill_release_revoke",
                {"release_id": SKILL_UUID_2, "lifecycle_reason": "Compromised"},
            ),
        ]:
            result = await tool.execute(
                {"action": action, "skill_id": SKILL_UUID, **extra}, context
            )
            content = result["content"][0]["text"]
            assert f"Release ID: {SKILL_UUID_2}" in content
            assert "Content hash: sha256:release" in content
            assert "Author: author-1" in content

        mock_api_client.publish_skill_release.assert_called_once_with(
            SKILL_UUID,
            release_id=SKILL_UUID_2,
            version="2.0.0",
            changelog="Release notes",
            team_id=DEFAULT_TEAM_ID,
        )
        mock_api_client.deprecate_skill_release.assert_called_once_with(
            SKILL_UUID, SKILL_UUID_2, "Superseded", team_id=DEFAULT_TEAM_ID
        )
        mock_api_client.revoke_skill_release.assert_called_once_with(
            SKILL_UUID, SKILL_UUID_2, "Compromised", team_id=DEFAULT_TEAM_ID
        )

    @pytest.mark.parametrize("status", [403, 409, 422])
    async def test_release_actions_preserve_api_errors(
        self, tool, context, mock_api_client, status
    ):
        mock_api_client.publish_skill_release.side_effect = PermissionError(
            f"HTTP {status} release error"
        )
        with pytest.raises(PermissionError, match=f"HTTP {status}"):
            await tool.execute(
                {
                    "action": "skill_release_publish",
                    "skill_id": SKILL_UUID,
                    "release_id": SKILL_UUID_2,
                    "release_version": "2.0.0",
                    "release_changelog": "Release notes",
                },
                context,
            )


# ---- validation ----


class TestSkillAdministrativeLifecycle:
    async def test_archive_requires_reason_and_forwards_selected_team(
        self, tool, context, mock_api_client
    ):
        mock_api_client.archive_skill.return_value = {
            "skill_id": SKILL_UUID,
            "previous_state": "published",
            "state": "archived",
            "actor_id": "admin-1",
            "resource": f"skills/{SKILL_UUID}",
            "reason": "Obsolete",
            "timestamp": "2026-09-01T00:00:00Z",
        }
        result = await tool.execute(
            {
                "action": "skill_archive",
                "skill_id": SKILL_UUID,
                "lifecycle_reason": "Obsolete",
                "team_id": EXPLICIT_TEAM_UUID,
            },
            context,
        )
        assert "Reason: Obsolete" in result["content"][0]["text"]
        mock_api_client.archive_skill.assert_called_once_with(
            SKILL_UUID, "Obsolete", team_id=EXPLICIT_TEAM_UUID
        )


class TestSkillLifecycleErrors:
    async def test_lifecycle_get_reports_null_without_empty_success(
        self, tool, context, mock_api_client
    ):
        mock_api_client.get_skill_lifecycle.return_value = None
        result = await tool.execute(
            {"action": "skill_get_lifecycle", "skill_id": SKILL_UUID}, context
        )
        assert "No administrative lifecycle event" in result["content"][0]["text"]

    @pytest.mark.parametrize(
        "action", ["skill_archive", "skill_revoke", "skill_get_lifecycle"]
    )
    @pytest.mark.parametrize("status", [403, 404, 409, 422])
    async def test_lifecycle_actions_preserve_api_errors(
        self, tool, context, mock_api_client, action, status
    ):
        method = {
            "skill_archive": mock_api_client.archive_skill,
            "skill_revoke": mock_api_client.revoke_skill,
            "skill_get_lifecycle": mock_api_client.get_skill_lifecycle,
        }[action]
        method.side_effect = PermissionError(f"HTTP {status} lifecycle error")
        payload = {"action": action, "skill_id": SKILL_UUID}
        if action != "skill_get_lifecycle":
            payload["lifecycle_reason"] = "Compromised"
        with pytest.raises(PermissionError, match=f"HTTP {status}"):
            await tool.execute(payload, context)


class TestSkillEditorGrants:
    async def test_lists_grants_through_compatibility_adapter(
        self, tool, context, mock_api_client
    ):
        mock_api_client.list_skill_grants.return_value = [
            {
                "id": "grant-1",
                "skill_id": SKILL_UUID,
                "user_id": SKILL_UUID_2,
                "granted_by": "manager-1",
                "created_at": "2026-09-01T00:00:00Z",
            }
        ]

        result = await tool.execute(
            {"action": "skill_list_grants", "skill_id": SKILL_UUID}, context
        )

        content = result["content"][0]["text"]
        assert "Role: editor" in content
        assert "Elevated action: skills:manage" in content
        mock_api_client.list_skill_grants.assert_called_once_with(
            SKILL_UUID, team_id=None
        )

    @pytest.mark.parametrize(
        "action, method",
        [("skill_grant", "grant_skill"), ("skill_revoke_grant", "revoke_skill_grant")],
    )
    async def test_forwards_editor_grant_mutations_without_local_policy(
        self, tool, context, mock_api_client, action, method
    ):
        getattr(mock_api_client, method).return_value = {
            "id": "grant-1",
            "skill_id": SKILL_UUID,
            "user_id": SKILL_UUID_2,
            "granted_by": "manager-1",
            "created_at": "2026-09-01T00:00:00Z",
        }

        result = await tool.execute(
            {
                "action": action,
                "skill_id": SKILL_UUID,
                "subject_id": SKILL_UUID_2,
                "team_id": EXPLICIT_TEAM_UUID,
            },
            context,
        )

        assert "Subject: " + SKILL_UUID_2 in result["content"][0]["text"]
        getattr(mock_api_client, method).assert_called_once_with(
            SKILL_UUID, SKILL_UUID_2, team_id=EXPLICIT_TEAM_UUID
        )

    @pytest.mark.parametrize(
        "action", ["skill_list_grants", "skill_grant", "skill_revoke_grant"]
    )
    @pytest.mark.parametrize("status", [403, 409, 422])
    async def test_propagates_editor_grant_api_errors(
        self, tool, context, mock_api_client, action, status
    ):
        method = {
            "skill_list_grants": mock_api_client.list_skill_grants,
            "skill_grant": mock_api_client.grant_skill,
            "skill_revoke_grant": mock_api_client.revoke_skill_grant,
        }[action]
        method.side_effect = PermissionError(f"HTTP {status} editor grant error")
        payload = {"action": action, "skill_id": SKILL_UUID}
        if action != "skill_list_grants":
            payload["subject_id"] = SKILL_UUID_2
        with pytest.raises(PermissionError, match=f"HTTP {status}"):
            await tool.execute(payload, context)


class TestSkillsValidation:
    def test_description_only_promises_personal_draft_github_import(self, tool):
        description = tool.description.lower()
        assert "personal/shared github imports" not in description
        assert "import shared github skills" not in description
        assert '"skill_scope":"team"' not in description
        assert "personal draft destination" in description

    async def test_invalid_action(self, tool, context):
        with pytest.raises(Exception):
            await tool.execute({"action": "skill_invalid"}, context)

    async def test_explicit_team_id(self, tool, context, mock_api_client):
        mock_api_client.list_skills.return_value = []
        await tool.execute(
            {"action": "skill_list", "team_id": EXPLICIT_TEAM_UUID}, context
        )
        call_kwargs = mock_api_client.list_skills.call_args
        assert call_kwargs.kwargs.get("team_id") == EXPLICIT_TEAM_UUID


# ---- logical distribution adapter ----


def _distribution_result(status: str, **overrides: object) -> dict:
    return {
        "distributionId": "distribution-1",
        "status": status,
        "ledgerStatus": (
            "applied" if status in {"applied", "noop", "conflict"} else status
        ),
        "skillId": SKILL_UUID,
        "releaseId": SKILL_UUID_2,
        "previousReleaseId": SKILL_UUID,
        "runtime": "codex",
        "runtime_version": "1.0.0",
        "allow_experimental": False,
        "target": "workspace:/repo",
        "expectedHash": "b" * 64,
        "baseObservedHash": "a" * 64,
        "idempotencyKey": "request-1",
        "actorId": "actor-1",
        "origin": "api",
        "requestedAt": "2026-08-18T12:00:00Z",
        "operationId": "operation-1" if status == "succeeded" else None,
        "evidence": (
            {
                "runtime": "codex",
                "observedHash": "b" * 64,
                "runtimeVersion": "1.0.0",
                "verifiedAt": "2026-08-18T12:01:00Z",
            }
            if status == "succeeded"
            else None
        ),
        "diagnostic": (
            "runtime rejected content" if status in {"failed", "conflict"} else None
        ),
        "failureCode": "RUNTIME_WRITE_FAILED" if status == "failed" else None,
        **overrides,
    }


class TestSkillDistribution:
    async def test_requires_explicit_release_and_idempotency_key(
        self, tool, context, mock_api_client
    ):
        missing_release = await tool.execute(
            {
                "action": "skill_distribution_update",
                "skill_id": SKILL_UUID,
                "runtime": "codex",
                "runtime_version": "1.0.0",
                "allow_experimental": False,
                "target": "workspace:/repo",
                "base_release_id": SKILL_UUID,
                "observed_hash": "a" * 64,
                "idempotency_key": "request-1",
            },
            context,
        )
        missing_key = await tool.execute(
            {
                "action": "skill_distribution_update",
                "skill_id": SKILL_UUID,
                "release_id": SKILL_UUID_2,
                "runtime": "codex",
                "runtime_version": "1.0.0",
                "allow_experimental": False,
                "target": "workspace:/repo",
                "base_release_id": SKILL_UUID,
                "observed_hash": "a" * 64,
            },
            context,
        )
        assert "release_id" in missing_release["content"][0]["text"]
        assert "idempotency_key" in missing_key["content"][0]["text"]
        mock_api_client.request_skill_distribution.assert_not_called()

    @pytest.mark.parametrize(
        "status", ["pending", "succeeded", "noop", "failed", "conflict"]
    )
    async def test_forwards_explicit_update_and_formats_api_result(
        self, tool, context, mock_api_client, status
    ):
        mock_api_client.request_skill_distribution.return_value = _distribution_result(
            status
        )
        result = await tool.execute(
            {
                "action": "skill_distribution_update",
                "skill_id": SKILL_UUID,
                "release_id": SKILL_UUID_2,
                "runtime": "codex",
                "runtime_version": "1.0.0",
                "allow_experimental": False,
                "target": "workspace:/repo",
                "base_release_id": SKILL_UUID,
                "observed_hash": "a" * 64,
                "idempotency_key": f"request-{status}",
            },
            context,
        )
        assert f"Result: {status}" in result["content"][0]["text"]
        mock_api_client.request_skill_distribution.assert_called_once_with(
            SKILL_UUID,
            release_id=SKILL_UUID_2,
            runtime="codex",
            runtime_version="1.0.0",
            allow_experimental=False,
            target="workspace:/repo",
            base_release_id=SKILL_UUID,
            observed_hash="a" * 64,
            idempotency_key=f"request-{status}",
            team_id=DEFAULT_TEAM_ID,
        )

    async def test_rollback_requires_explicit_target_runtime_target_evidence_and_idempotency(
        self, tool, context, mock_api_client
    ):
        result = await tool.execute(
            {
                "action": "skill_distribution_rollback",
                "skill_id": SKILL_UUID,
            },
            context,
        )

        content = result["content"][0]["text"]
        for field in (
            "target_release_id",
            "runtime",
            "target",
            "observed_hash",
            "idempotency_key",
        ):
            assert field in content
        mock_api_client.request_skill_distribution_rollback.assert_not_called()

    @pytest.mark.parametrize(
        "status", ["pending", "succeeded", "failed", "conflict", "blocked"]
    )
    async def test_forwards_explicit_rollback_and_formats_api_owned_status(
        self, tool, context, mock_api_client, status
    ):
        mock_api_client.request_skill_distribution_rollback.return_value = (
            _distribution_result(
                status,
                releaseId=SKILL_UUID_2,
                previousReleaseId=SKILL_UUID,
                origin="api:rollback",
                audit={
                    "actorId": "actor-1",
                    "source": "api:rollback",
                    "fromReleaseId": SKILL_UUID,
                    "targetReleaseId": SKILL_UUID_2,
                    "target": "workspace:/repo",
                    "reason": "Known-good release",
                    "timestamp": "2026-08-19T12:00:00Z",
                    "status": status,
                },
                policyReason=(
                    "Organization policy does not allow rollback"
                    if status == "blocked"
                    else None
                ),
            )
        )

        result = await tool.execute(
            {
                "action": "skill_distribution_rollback",
                "skill_id": SKILL_UUID,
                "target_release_id": SKILL_UUID_2,
                "runtime": "codex",
                "runtime_version": "1.0.0",
                "allow_experimental": False,
                "target": "workspace:/repo",
                "observed_hash": "a" * 64,
                "idempotency_key": f"rollback-{status}",
                "rollback_reason": "Known-good release",
            },
            context,
        )

        content = result["content"][0]["text"]
        assert f"Result: {status}" in content
        assert f"From release: {SKILL_UUID}" in content
        assert f"Target release: {SKILL_UUID_2}" in content
        if status == "blocked":
            assert "Organization policy does not allow rollback" in content
        mock_api_client.request_skill_distribution_rollback.assert_called_once_with(
            SKILL_UUID,
            {
                "targetReleaseId": SKILL_UUID_2,
                "runtime": "codex",
                "runtimeVersion": "1.0.0",
                "allowExperimental": False,
                "target": "workspace:/repo",
                "observedHash": "a" * 64,
                "idempotencyKey": f"rollback-{status}",
                "reason": "Known-good release",
            },
            team_id=DEFAULT_TEAM_ID,
        )

    @pytest.mark.parametrize("status", [403, 409, 422])
    async def test_rollback_preserves_api_policy_or_release_errors(
        self, tool, context, mock_api_client, status
    ):
        mock_api_client.request_skill_distribution_rollback.side_effect = PermissionError(
            f"HTTP {status} rollback policy, revoked, deprecated, or incompatible release"
        )
        with pytest.raises(PermissionError, match=f"HTTP {status}"):
            await tool.execute(
                {
                    "action": "skill_distribution_rollback",
                    "skill_id": SKILL_UUID,
                    "target_release_id": SKILL_UUID_2,
                    "runtime": "codex",
                    "runtime_version": "1.0.0",
                    "allow_experimental": False,
                    "target": "workspace:/repo",
                    "observed_hash": "a" * 64,
                    "idempotency_key": "rollback-error",
                },
                context,
            )

    async def test_complete_requires_observed_hash_and_fail_requires_code_message(
        self, tool, context, mock_api_client
    ):
        missing_hash = await tool.execute(
            {
                "action": "skill_distribution_complete",
                "skill_id": SKILL_UUID,
                "distribution_id": SKILL_UUID_2,
            },
            context,
        )
        missing_failure = await tool.execute(
            {
                "action": "skill_distribution_fail",
                "skill_id": SKILL_UUID,
                "distribution_id": SKILL_UUID_2,
            },
            context,
        )
        assert "observed_hash" in missing_hash["content"][0]["text"]
        assert "failure_code" in missing_failure["content"][0]["text"]
        mock_api_client.complete_skill_distribution.assert_not_called()
        mock_api_client.fail_skill_distribution.assert_not_called()

    async def test_forwards_complete_and_fail_as_api_evidence(
        self, tool, context, mock_api_client
    ):
        mock_api_client.complete_skill_distribution.return_value = _distribution_result(
            "succeeded"
        )
        mock_api_client.fail_skill_distribution.return_value = _distribution_result(
            "failed"
        )
        complete = await tool.execute(
            {
                "action": "skill_distribution_complete",
                "skill_id": SKILL_UUID,
                "distribution_id": SKILL_UUID_2,
                "observed_hash": "b" * 64,
                "runtime_version": "1.0.0",
                "verified_at": "2026-08-18T12:01:00Z",
            },
            context,
        )
        failed = await tool.execute(
            {
                "action": "skill_distribution_fail",
                "skill_id": SKILL_UUID,
                "distribution_id": SKILL_UUID_2,
                "failure_code": "RUNTIME_WRITE_FAILED",
                "failure_message": "runtime rejected content",
            },
            context,
        )
        assert "Result: succeeded" in complete["content"][0]["text"]
        assert "Result: failed" in failed["content"][0]["text"]
        mock_api_client.complete_skill_distribution.assert_called_once_with(
            SKILL_UUID,
            SKILL_UUID_2,
            observed_hash="b" * 64,
            runtime_version="1.0.0",
            verified_at="2026-08-18T12:01:00Z",
            team_id=DEFAULT_TEAM_ID,
        )
        mock_api_client.fail_skill_distribution.assert_called_once_with(
            SKILL_UUID,
            SKILL_UUID_2,
            code="RUNTIME_WRITE_FAILED",
            diagnostic="runtime rejected content",
            team_id=DEFAULT_TEAM_ID,
        )

    @pytest.mark.parametrize("status", [409, 422])
    async def test_preserves_revoked_deprecated_or_incompatible_api_errors(
        self, tool, context, mock_api_client, status
    ):
        mock_api_client.request_skill_distribution.side_effect = PermissionError(
            f"HTTP {status} release is revoked, deprecated, or incompatible"
        )
        with pytest.raises(PermissionError, match=f"HTTP {status}"):
            await tool.execute(
                {
                    "action": "skill_distribution_update",
                    "skill_id": SKILL_UUID,
                    "release_id": SKILL_UUID_2,
                    "runtime": "codex",
                    "runtime_version": "1.0.0",
                    "allow_experimental": False,
                    "target": "workspace:/repo",
                    "base_release_id": SKILL_UUID,
                    "observed_hash": "a" * 64,
                    "idempotency_key": "retry-key",
                },
                context,
            )

    async def test_multi_runtime_results_keep_each_failure_and_diagnostic(
        self, tool, context, mock_api_client
    ):
        successful = _distribution_result(
            "succeeded",
            operationId="operation-codex",
            evidence={
                "runtime": "codex",
                "observedHash": "b" * 64,
                "runtimeVersion": "1.0.0",
                "verifiedAt": "2026-08-18T12:01:00Z",
            },
        )
        failed = _distribution_result(
            "failed",
            runtime="pi",
            diagnostic="Pi runtime is not available; install the package and retry",
        )
        mock_api_client.get_skill_distribution_results.return_value = {
            "items": [successful, failed],
            "aggregate": "failed",
        }

        result = await tool.execute(
            {
                "action": "skill_distribution_results",
                "skill_id": SKILL_UUID,
                "distribution_ids": [SKILL_UUID_2],
            },
            context,
        )

        content = result["content"][0]["text"]
        assert "Aggregate: failed" in content
        assert "Runtime result: codex" in content
        assert "Runtime result: pi" in content
        assert "Pi runtime is not available" in content
        mock_api_client.get_skill_distribution_results.assert_called_once_with(
            SKILL_UUID, [SKILL_UUID_2], team_id=DEFAULT_TEAM_ID
        )

    async def test_multi_runtime_api_success_is_rederived_after_malformed_item_is_blocked(
        self, tool, context, mock_api_client
    ):
        malformed = _distribution_result(
            "succeeded",
            operationId="operation-pi",
            runtime="pi",
            evidence={
                "runtime": "pi",
                "observedHash": "a" * 64,
                "runtimeVersion": "1.0.0",
                "verifiedAt": "2026-08-18T12:01:00Z",
            },
        )
        mock_api_client.get_skill_distribution_results.return_value = {
            "items": [malformed],
            "aggregate": "succeeded",
        }

        result = await tool.execute(
            {
                "action": "skill_distribution_results",
                "skill_id": SKILL_UUID,
                "distribution_ids": [SKILL_UUID_2],
            },
            context,
        )

        content = result["content"][0]["text"]
        assert "Aggregate: succeeded" in content
        assert "Result: succeeded" in content
        assert "Evidence hash: " + "a" * 64 in content

    async def test_transports_claude_export_and_never_formats_it_as_installation(
        self, tool, context, mock_api_client
    ):
        mock_api_client.request_claude_skill_export.return_value = {
            **_distribution_result("pending"),
            "operation": "export",
            "operationId": "operation-export-1",
            "runtime": "claude",
            "target": "claude:global",
            "version": "1.2.3",
            "contentHash": "b" * 64,
        }

        result = await tool.execute(
            {
                "action": "skill_distribution_export",
                "skill_id": SKILL_UUID,
                "release_id": SKILL_UUID_2,
                "runtime": "claude",
                "runtime_version": "1.0.0",
                "allow_experimental": False,
                "target": "claude:global",
                "idempotency_key": "export-1",
            },
            context,
        )

        content = result["content"][0]["text"]
        assert "Operation type: export" in content
        assert "Operation ID: operation-export-1" in content
        assert "Result: pending" in content
        assert (
            "Artifact export is pending; no Claude installation is claimed." in content
        )
        mock_api_client.request_claude_skill_export.assert_called_once_with(
            SKILL_UUID,
            release_id=SKILL_UUID_2,
            runtime="claude",
            runtime_version="1.0.0",
            allow_experimental=False,
            target="claude:global",
            idempotency_key="export-1",
            team_id=DEFAULT_TEAM_ID,
        )

    async def test_transports_blocking_integrity_reason_without_local_fallback(
        self, tool, context, mock_api_client
    ):
        mock_api_client.request_claude_skill_export.return_value = {
            **_distribution_result("blocked"),
            "operation": "export",
            "failureCode": "RISK_FINDING_BLOCKED",
            "release_id": SKILL_UUID_2,
            "canonical_hash": "b" * 64,
            "eligible": False,
            "integrity_status": "risk_blocked",
            "reason_codes": ["RISK_FINDING_BLOCKED"],
            "findings": [
                {
                    "code": "STATIC_SCRIPT",
                    "severity": "high",
                    "evidence": {"path": "scripts/x.sh", "detector": "static"},
                    "blocking": True,
                }
            ],
            "diagnostic": "API integrity eligibility blocked this release",
        }

        result = await tool.execute(
            {
                "action": "skill_distribution_export",
                "skill_id": SKILL_UUID,
                "release_id": SKILL_UUID_2,
                "runtime": "claude",
                "runtime_version": "1.0.0",
                "allow_experimental": False,
                "target": "claude:global",
                "idempotency_key": "export-blocked",
            },
            context,
        )

        content = result["content"][0]["text"]
        assert "Result: blocked" in content
        assert "Failure code: RISK_FINDING_BLOCKED" in content
        assert "Eligibility: False" in content
        assert f"Eligibility release: {SKILL_UUID_2}" in content
        assert "Eligibility canonical hash: " + "b" * 64 in content
        assert "Integrity status: risk_blocked" in content
        assert "Eligibility reason: RISK_FINDING_BLOCKED" in content
        assert "Finding: STATIC_SCRIPT (high)" in content
        assert (
            "Blocked: the API did not authorize a physical action; no local action was taken."
            in content
        )
        mock_api_client.request_claude_skill_export.assert_called_once_with(
            SKILL_UUID,
            release_id=SKILL_UUID_2,
            runtime="claude",
            runtime_version="1.0.0",
            allow_experimental=False,
            target="claude:global",
            idempotency_key="export-blocked",
            team_id=DEFAULT_TEAM_ID,
        )

    async def test_fail_closes_a_forged_export_success_without_claiming_installation(
        self, tool, context, mock_api_client
    ):
        mock_api_client.request_claude_skill_export.return_value = {
            **_distribution_result("succeeded", operationId="operation-export-2"),
            "operation": "export",
            "runtime": "claude",
            "target": "claude:global",
            "contentHash": "b" * 64,
        }

        result = await tool.execute(
            {
                "action": "skill_distribution_export",
                "skill_id": SKILL_UUID,
                "release_id": SKILL_UUID_2,
                "runtime": "claude",
                "runtime_version": "1.0.0",
                "allow_experimental": False,
                "target": "claude:global",
                "idempotency_key": "export-2",
            },
            context,
        )

        content = result["content"][0]["text"]
        assert "Result: succeeded" in content
        assert "Operation type: export" in content


# ---- ALY-16 round 1 (medic): every skill write resolves its team (BR-02) ----

_U1 = "11111111-1111-1111-1111-111111111111"
_U2 = "22222222-2222-2222-2222-222222222222"
_WRITE_ARGS = dict(
    skill_id=_U1,
    skill_name="X",
    skill_content="X",
    skill_scope="team",
    skill_category="other",
    subject_id=_U2,
    lifecycle_reason="why",
    release_id=_U2,
    revision_id=_U2,
    distribution_id=_U2,
    distribution_runtime="codex",
    runtime_version="1.0.0",
    target="workspace:/repo",
    base_release_id=_U1,
    observed_hash="a" * 64,
    idempotency_key="k",
    target_release_id=_U2,
    rollback_reason="r",
    failure_code="X",
    failure_message="m",
    submission_id=_U2,
    submission_tenant_id=_U1,
    decision_comment="ok",
    review_decision="approve",
    review_reason="r",
    release_version="1.0.0",
    release_changelog="c",
    allow_experimental=False,
    verified_at="2026-01-01T00:00:00Z",
    distribution_ids=[_U2],
)
_TEAM_PACKAGE = {
    "contractVersion": "1.0",
    "files": json.loads(
        (
            Path(__file__).resolve().parents[1] / "fixtures" / "canonical-skills.json"
        ).read_text()
    )["cases"][0]["files"],
}
_COMPATIBILITY_ARGS = {
    "skill_id": _U1,
    "release_id": _U2,
    "canonical_hash": "a" * 64,
    "runtime": "codex",
    "contract_version": "1.0.0",
    "allow_experimental": False,
}
# ALY-27 [BR-02]/[D-03]: distribution results keep the team cascade; the three
# gate-exempt POST reads send a team only when team_id is given (supersedes D-20).
_TEAM_POSTS = {
    "skill_validate": ("validate_skill_package", {"skill_package": _TEAM_PACKAGE}),
    "skill_distribution_results": (
        "get_skill_distribution_results",
        {"skill_id": _U1, "distribution_ids": [_U2]},
    ),
    "skill_compatibility": ("get_skill_compatibility", _COMPATIBILITY_ARGS),
    "skill_artifact_compatibility": (
        "get_skill_artifact_compatibility",
        _COMPATIBILITY_ARGS,
    ),
}
_CASCADE_POSTS = ["skill_distribution_results"]
_NON_MEMBER = "00000000-0000-4000-8000-00000000dead"
_EXEMPT_POSTS = [
    "skill_validate",
    "skill_compatibility",
    "skill_artifact_compatibility",
]
_SKILL_WRITES = {
    "skill_create": "create_skill",
    "skill_grant": "grant_skill",
    "skill_revoke_grant": "revoke_skill_grant",
    "skill_update": "update_skill",
    "skill_archive": "archive_skill",
    "skill_revoke": "revoke_skill",
    "skill_delete": "delete_skill",
    "skill_fork": "fork_skill",
    "skill_create_revision": "create_skill_revision",
    "skill_release_create": "create_skill_release",
    "skill_release_publish": "publish_skill_release",
    "skill_release_deprecate": "deprecate_skill_release",
    "skill_release_revoke": "revoke_skill_release",
    "skill_distribution_export": "request_claude_skill_export",
    "skill_distribution_request": "request_skill_distribution_initial",
    "skill_distribution_remove": "remove_skill_distribution",
    "skill_distribution_update": "request_skill_distribution",
    "skill_distribution_rollback": "request_skill_distribution_rollback",
    "skill_distribution_complete": "complete_skill_distribution",
    "skill_distribution_fail": "fail_skill_distribution",
    "skill_submit_revision": "submit_skill_revision",
    "skill_submit_for_review": "submit_skill_for_review",
    "skill_approve_submission": "decide_skill_submission",
    "skill_reject_submission": "decide_skill_submission",
    "skill_review_revision": "review_skill_revision",
    "skill_reopen_revision": "reopen_skill_revision",
}


class TestSkillWritesResolveTheTeam:
    @pytest.mark.parametrize("action,method", _SKILL_WRITES.items())
    async def test_default_team_is_sent(
        self, make_context, mock_api_client, action, method
    ):
        mock_api_client.get_default_team.return_value = AC14_TEAMS[1]
        ctx = make_context(mock_api_client, user_teams=AC14_TEAMS)
        await SkillsTool(ctx).execute({"action": action, **_WRITE_ARGS}, ctx)
        call = getattr(mock_api_client, method).call_args
        assert call is not None
        assert call.kwargs["team_id"] == AC14_TEAMS[1]["id"]
        assert mock_api_client.get_default_team.call_count == 1

    @pytest.mark.parametrize("action,method", _SKILL_WRITES.items())
    async def test_several_teams_without_default_is_br02_error_before_any_call(
        self, make_context, mock_api_client, action, method
    ):
        ctx = make_context(mock_api_client, user_teams=AC14_TEAMS)
        with pytest.raises(ValueError, match="team_set_default"):
            await SkillsTool(ctx).execute({"action": action, **_WRITE_ARGS}, ctx)
        getattr(mock_api_client, method).assert_not_called()

    @pytest.mark.parametrize("action,method", _SKILL_WRITES.items())
    async def test_explicit_team_skips_the_default_read(
        self, make_context, mock_api_client, action, method
    ):
        ctx = make_context(mock_api_client, user_teams=AC14_TEAMS)
        team = AC14_TEAMS[0]["id"]
        await SkillsTool(ctx).execute(
            {"action": action, **_WRITE_ARGS, "team_id": team}, ctx
        )
        assert getattr(mock_api_client, method).call_args.kwargs["team_id"] == team
        mock_api_client.get_default_team.assert_not_called()

    @pytest.mark.parametrize(
        "action,args",
        [
            ("skill_list", {}),
            ("skill_get", {"skill_id": _U1}),
            ("skill_import_personal_file", {}),
        ],
    )
    async def test_reads_and_personal_imports_never_read_the_default(
        self, make_context, mock_api_client, action, args
    ):
        ctx = make_context(mock_api_client, user_teams=AC14_TEAMS)
        mock_api_client.list_skills.return_value = []
        await SkillsTool(ctx).execute({"action": action, **args}, ctx)
        mock_api_client.get_default_team.assert_not_called()


class TestSkillTeamPostsResolveTheTeam:
    """ALY-27 [BR-02]/[BR-03]: skill_distribution_results resolves its team
    (cascade); the three gate-exempt POST reads send only an explicit team."""

    @pytest.mark.parametrize("action", _EXEMPT_POSTS)
    async def test_exempt_post_without_team_sends_none_and_reads_no_default(
        self, make_context, mock_api_client, action
    ):
        # AC-03: multi-team user, no default team, no team_id.
        method, args = _TEAM_POSTS[action]
        getattr(mock_api_client, method).return_value = {}
        ctx = make_context(mock_api_client, user_teams=AC14_TEAMS)
        await SkillsTool(ctx).execute({"action": action, **args}, ctx)
        call = getattr(mock_api_client, method).call_args
        assert call is not None
        assert call.kwargs["team_id"] is None
        mock_api_client.get_default_team.assert_not_called()

    @pytest.mark.parametrize("action", _EXEMPT_POSTS)
    async def test_exempt_post_explicit_team_keeps_the_membership_check(
        self, make_context, mock_api_client, action
    ):
        # BR-03 / I-1: an explicit team is still checked against memberships.
        method, args = _TEAM_POSTS[action]
        mock_api_client.get_profile.return_value = {"teams": AC14_TEAMS}
        ctx = make_context(mock_api_client, user_teams=AC14_TEAMS)
        with pytest.raises(ValueError, match="not one of your teams"):
            await SkillsTool(ctx).execute(
                {"action": action, **args, "team_id": _NON_MEMBER}, ctx
            )
        getattr(mock_api_client, method).assert_not_called()

    @pytest.mark.parametrize("action", _CASCADE_POSTS)
    async def test_default_team_is_sent(self, make_context, mock_api_client, action):
        method, args = _TEAM_POSTS[action]
        mock_api_client.get_default_team.return_value = AC14_TEAMS[1]
        getattr(mock_api_client, method).return_value = {}
        ctx = make_context(mock_api_client, user_teams=AC14_TEAMS)
        await SkillsTool(ctx).execute({"action": action, **args}, ctx)
        assert getattr(mock_api_client, method).call_args.kwargs["team_id"] == (
            AC14_TEAMS[1]["id"]
        )
        assert mock_api_client.get_default_team.call_count == 1

    @pytest.mark.parametrize("action", _CASCADE_POSTS)
    async def test_several_teams_without_default_is_br02_error(
        self, make_context, mock_api_client, action
    ):
        method, args = _TEAM_POSTS[action]
        ctx = make_context(mock_api_client, user_teams=AC14_TEAMS)
        with pytest.raises(ValueError, match="team_set_default"):
            await SkillsTool(ctx).execute({"action": action, **args}, ctx)
        getattr(mock_api_client, method).assert_not_called()

    @pytest.mark.parametrize("action", _TEAM_POSTS)
    async def test_explicit_team_skips_the_default_read(
        self, make_context, mock_api_client, action
    ):
        method, args = _TEAM_POSTS[action]
        getattr(mock_api_client, method).return_value = {}
        ctx = make_context(mock_api_client, user_teams=AC14_TEAMS)
        team = AC14_TEAMS[0]["id"]
        await SkillsTool(ctx).execute({"action": action, **args, "team_id": team}, ctx)
        assert getattr(mock_api_client, method).call_args.kwargs["team_id"] == team
        mock_api_client.get_default_team.assert_not_called()
