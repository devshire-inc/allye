"""Contracts for the default, library-focused Skills MCP tool."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from allye_mcp.application.tools import build_tools
from allye_mcp.application.tool_registry import build_default_registry
from allye_mcp.application.tools.library_skills import LibrarySkillsTool
from allye_mcp.application.tools.skills import SkillsTool
from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.auth.errors import McpHttpError
from tests.conftest import DEFAULT_TEAM_ID

SKILL_ID = "11111111-1111-1111-1111-111111111111"
REVISION_ID = "22222222-2222-2222-2222-222222222222"
HEX_REVISION_ID = "a" * 64
EXPLICIT_TEAM_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
ACTIONS = {
    "skill_list",
    "skill_get",
    "skill_create",
    "skill_update",
    "skill_delete",
    "skill_list_revisions",
    "skill_restore_revision",
}


@pytest.fixture()
def context(make_context, mock_api_client):
    # ALY-16 round 1: explicit team ids are membership-checked.
    return make_context(
        mock_api_client,
        default_team=DEFAULT_TEAM_ID,
        user_teams=[
            {"id": DEFAULT_TEAM_ID, "name": "Default"},
            {"id": EXPLICIT_TEAM_ID, "name": "Explicit"},
        ],
    )


@pytest.fixture()
def tool(context):
    return LibrarySkillsTool(context)


def _schema_actions(tool: LibrarySkillsTool) -> set[str]:
    return {
        branch["properties"]["action"]["const"]
        for branch in tool.schema()["inputSchema"]["oneOf"]
    }


def _resource(**overrides: object) -> dict:
    return {
        "id": SKILL_ID,
        "name": "Writing tests",
        "description": "A concise guide",
        "content": "# Writing tests\n\nPrefer observable behavior.",
        "scope": "team",
        "category": "testing",
        "owner": {"id": "owner-1", "name": "Platform"},
        "updated_at": "2026-09-17T12:30:00Z",
        "revision": {"id": REVISION_ID, "version": "4"},
        "capabilities": {"edit": True, "trash": True},
        "lifecycle_status": "draft",
        "release": {"id": "release-secret", "canonical_hash": "secret-hash"},
        **overrides,
    }


class TestLibrarySkillsSchema:
    def test_advertises_exactly_the_seven_library_actions(self, tool):
        schema = tool.schema()["inputSchema"]

        assert _schema_actions(tool) == ACTIONS
        assert len(schema["oneOf"]) == 7
        assert "skill_release_publish" not in str(schema)
        assert "skill_approve_submission" not in str(schema)
        assert "is_active" not in str(schema)

    def test_each_action_only_advertises_its_relevant_fields(self, tool):
        branches = {
            branch["properties"]["action"]["const"]: set(branch["properties"])
            for branch in tool.schema()["inputSchema"]["oneOf"]
        }

        assert branches["skill_get"] == {"action", "skill_id", "team_id"}
        assert branches["skill_restore_revision"] == {
            "action",
            "skill_id",
            "revision_id",
            "team_id",
        }
        assert branches["skill_update"] == {
            "action",
            "skill_id",
            "name",
            "description",
            "content",
            "category",
            "team_id",
        }

    def test_default_registry_discovery_exposes_only_the_library_actions(self, context):
        definitions = build_default_registry(context).list_definitions()
        skills = [
            definition for definition in definitions if definition["name"] == "skills"
        ]

        assert len(skills) == 1
        assert {
            branch["properties"]["action"]["const"]
            for branch in skills[0]["inputSchema"]["oneOf"]
        } == ACTIONS

    def test_default_registry_uses_the_library_tool_and_keeps_legacy_unit_testable(
        self, context
    ):
        registered = [
            candidate
            for candidate in build_tools(context)
            if candidate.name == "skills"
        ]

        assert len(registered) == 1
        assert isinstance(registered[0], LibrarySkillsTool)
        assert not isinstance(registered[0], SkillsTool)
        assert SkillsTool(context).name == "skills"


class TestLibrarySkillsOperations:
    async def test_lists_authorized_workspace_documents_not_only_official_releases(
        self, tool, context, mock_api_client
    ):
        mock_api_client.list_library_skills.return_value = {
            "data": [_resource()],
            "total": 1,
            "limit": 10,
            "offset": 0,
        }

        result = await tool.execute(
            {
                "action": "skill_list",
                "scope": "team",
                "category": "testing",
                "query": "writing",
                "limit": 10,
            },
            context,
        )

        # Retargeted (ALY-16 BR-11): reads send only an explicit team.
        mock_api_client.list_library_skills.assert_called_once_with(
            team_id=None,
            scope="team",
            category="testing",
            query="writing",
            limit=10,
            offset=0,
        )
        rendered = result["content"][0]["text"]
        assert "Writing tests" in rendered
        assert "Scope: team" in rendered
        assert "Owner: Platform (owner-1)" in rendered
        assert "Updated: 2026-09-17T12:30:00Z" in rendered
        assert "release-secret" not in rendered
        assert "secret-hash" not in rendered
        assert "Lifecycle" not in rendered

    async def test_get_renders_current_document_content(
        self, tool, context, mock_api_client
    ):
        mock_api_client.get_skill.return_value = _resource()

        result = await tool.execute(
            {"action": "skill_get", "skill_id": SKILL_ID}, context
        )

        mock_api_client.get_skill.assert_called_once_with(SKILL_ID, team_id=None)
        mock_api_client.get_default_team.assert_not_called()
        rendered = result["content"][0]["text"]
        assert "# Writing tests" in rendered
        assert f"Revision: {REVISION_ID}" in rendered
        assert "Version: 4" in rendered

    async def test_create_defaults_category_and_uses_explicit_team_context(
        self, tool, context, mock_api_client
    ):
        mock_api_client.create_skill.return_value = _resource(category="other")

        await tool.execute(
            {
                "action": "skill_create",
                "name": "Writing tests",
                "content": "# Writing tests\\n\\nPrefer behavior.",
                "scope": "team",
                "team_id": EXPLICIT_TEAM_ID,
            },
            context,
        )

        mock_api_client.create_skill.assert_called_once_with(
            {
                "scope": "team",
                "name": "Writing tests",
                "content": "# Writing tests\n\nPrefer behavior.",
                "category": "other",
            },
            team_id=EXPLICIT_TEAM_ID,
        )

    async def test_team_create_requires_context_but_personal_create_does_not(
        self, make_context, mock_api_client
    ):
        context = make_context(mock_api_client, default_team=None, user_teams=[])
        tool = LibrarySkillsTool(context)
        mock_api_client.create_skill.return_value = _resource(scope="personal")

        await tool.execute(
            {
                "action": "skill_create",
                "name": "Personal guide",
                "content": "# Personal",
                "scope": "personal",
            },
            context,
        )

        mock_api_client.create_skill.assert_called_once_with(
            {
                "scope": "personal",
                "name": "Personal guide",
                "content": "# Personal",
                "category": "other",
            },
            team_id=None,
        )
        mock_api_client.create_skill.reset_mock()

        # Retargeted wording (ALY-16 BR-02 tool error).
        with pytest.raises(ValueError, match="no teams were found"):
            await tool.execute(
                {
                    "action": "skill_create",
                    "name": "Team guide",
                    "content": "# Team",
                    "scope": "team",
                },
                context,
            )
        mock_api_client.create_skill.assert_not_called()

    async def test_update_forwards_only_document_fields(
        self, tool, context, mock_api_client
    ):
        mock_api_client.update_skill.return_value = _resource(name="Updated")

        await tool.execute(
            {
                "action": "skill_update",
                "skill_id": SKILL_ID,
                "name": "Updated",
                "content": "# Updated",
            },
            context,
        )

        mock_api_client.update_skill.assert_called_once_with(
            SKILL_ID,
            {"name": "Updated", "content": "# Updated"},
            team_id=DEFAULT_TEAM_ID,
        )
        with pytest.raises(ValidationError):
            await tool.execute(
                {
                    "action": "skill_update",
                    "skill_id": SKILL_ID,
                    "is_active": False,
                },
                context,
            )

    async def test_delete_moves_the_skill_to_trash(
        self, tool, context, mock_api_client
    ):
        mock_api_client.trash_skill.return_value = {"id": SKILL_ID, "is_active": False}

        result = await tool.execute(
            {"action": "skill_delete", "skill_id": SKILL_ID}, context
        )

        mock_api_client.trash_skill.assert_called_once_with(
            SKILL_ID, team_id=DEFAULT_TEAM_ID
        )
        rendered = result["content"][0]["text"]
        assert "moved to trash" in rendered
        assert "Active:" not in rendered
        assert "Status:" not in rendered
        mock_api_client.delete_skill.assert_not_called()

    async def test_lists_simple_revision_history(self, tool, context, mock_api_client):
        mock_api_client.list_skill_revisions.return_value = [
            {
                "id": REVISION_ID,
                "version": "3",
                "author": {"id": "author-1", "name": "Ada"},
                "created_at": "2026-09-16T09:00:00Z",
                "status": "draft",
                "canonical_hash": "hidden",
            }
        ]

        result = await tool.execute(
            {"action": "skill_list_revisions", "skill_id": SKILL_ID}, context
        )

        rendered = result["content"][0]["text"]
        assert f"Revision: {REVISION_ID}" in rendered
        assert "Version: 3" in rendered
        assert "Author: Ada (author-1)" in rendered
        assert "Date: 2026-09-16T09:00:00Z" in rendered
        assert "draft" not in rendered
        assert "hidden" not in rendered

    async def test_restore_returns_the_new_current_document(
        self, tool, context, mock_api_client
    ):
        mock_api_client.restore_skill_revision.return_value = _resource(
            revision={"id": "33333333-3333-3333-3333-333333333333", "version": "5"}
        )

        result = await tool.execute(
            {
                "action": "skill_restore_revision",
                "skill_id": SKILL_ID,
                "revision_id": HEX_REVISION_ID,
            },
            context,
        )

        mock_api_client.restore_skill_revision.assert_called_once_with(
            SKILL_ID, HEX_REVISION_ID, team_id=DEFAULT_TEAM_ID
        )
        rendered = result["content"][0]["text"]
        assert "Restored as a new revision" in rendered
        assert "# Writing tests" in rendered
        assert "Version: 5" in rendered

        with pytest.raises(ValidationError):
            await tool.execute(
                {
                    "action": "skill_restore_revision",
                    "skill_id": SKILL_ID,
                    "revision_id": "../unsafe",
                },
                context,
            )

    @pytest.mark.parametrize(
        "error",
        [
            AllyeApiError("HTTP 404 calling skill: not found", status_code=404),
            AllyeApiError("HTTP 409 calling skill: revision conflict", status_code=409),
            McpHttpError(403, "MCP_FORBIDDEN", "The MCP operation is not permitted."),
        ],
    )
    async def test_api_errors_are_not_converted_to_success(
        self, tool, context, mock_api_client, error
    ):
        mock_api_client.get_skill.side_effect = error

        with pytest.raises(type(error), match=str(error)):
            await tool.execute({"action": "skill_get", "skill_id": SKILL_ID}, context)


class TestLibrarySkillsTeamResolution:
    """ALY-16 BR-02: writes resolve explicit → default → single → error."""

    async def test_team_create_uses_the_default_team(
        self, make_context, mock_api_client
    ):
        mock_api_client.get_default_team.return_value = {
            "id": EXPLICIT_TEAM_ID,
            "name": "B",
        }
        mock_api_client.create_skill.return_value = _resource()
        ctx = make_context(mock_api_client)
        await LibrarySkillsTool(ctx).execute(
            {"action": "skill_create", "name": "N", "content": "# C", "scope": "team"},
            ctx,
        )
        assert mock_api_client.create_skill.call_args.kwargs["team_id"] == (
            EXPLICIT_TEAM_ID
        )
        assert mock_api_client.get_default_team.call_count == 1

    async def test_write_with_several_teams_and_no_default_is_br02_error(
        self, make_context, mock_api_client
    ):
        teams = [{"id": "a", "name": "A"}, {"id": "b", "name": "B"}]
        ctx = make_context(mock_api_client, user_teams=teams)
        with pytest.raises(ValueError, match="team_set_default"):
            await LibrarySkillsTool(ctx).execute(
                {"action": "skill_delete", "skill_id": SKILL_ID}, ctx
            )
        mock_api_client.trash_skill.assert_not_called()
