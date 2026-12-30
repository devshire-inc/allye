from __future__ import annotations

import pytest

from allye_mcp.application.tools.team import (
    DEFAULT_TEAM_RULE,
    TeamTool,
    ensure_teams_loaded,
)
from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.auth.errors import McpHttpError
from tests.conftest import SAMPLE_TEAMS


@pytest.fixture()
def context(make_context, mock_api_client):
    mock_api_client.get_profile.return_value = {"teams": SAMPLE_TEAMS}
    ctx = make_context(
        mock_api_client,
        default_team=None,
        default_team_name=None,
        user_teams=SAMPLE_TEAMS,
    )
    return ctx


@pytest.fixture()
def tool(context):
    return TeamTool(context)


class TestTeamMembers:
    async def test_lists_members_of_team(self, tool, context, mock_api_client):
        mock_api_client.list_members.return_value = [
            {"id": "u1", "name": "Alice", "email": "alice@example.com"},
            {"id": "u2", "name": "Bob", "email": "bob@example.com"},
        ]
        result = await tool.execute(
            {"action": "team_members", "team_query": "Development"}, context
        )
        content = result["content"][0]["text"]
        assert "Alice" in content and "u1" in content
        assert "Bob" in content and "u2" in content
        mock_api_client.list_members.assert_called_once_with(team_id="aaa-111")

    # Retargeted (ALY-16 BR-02): no query → the resolve_team_id cascade. With
    # no default and several teams this is a tool error listing the teams.
    async def test_no_query_without_default_raises_with_team_list(
        self, tool, context, mock_api_client
    ):
        with pytest.raises(ValueError) as raised:
            await tool.execute({"action": "team_members"}, context)
        message = str(raised.value)
        assert "No default team is set" in message
        assert "team_set_default" in message
        mock_api_client.list_members.assert_not_called()

    async def test_no_query_uses_the_api_default_team(
        self, tool, context, mock_api_client
    ):
        mock_api_client.get_default_team.return_value = _team(
            "bbb-222", "Marketing", "MKTG"
        )
        mock_api_client.list_members.return_value = [{"id": "u1", "name": "A"}]
        result = await tool.execute({"action": "team_members"}, context)
        mock_api_client.list_members.assert_called_once_with(team_id="bbb-222")
        assert "Members of Marketing" in result["content"][0]["text"]

    async def test_no_query_single_team_uses_that_team(
        self, make_context, mock_api_client
    ):
        only = [SAMPLE_TEAMS[0]]
        mock_api_client.get_profile.return_value = {"teams": only}
        ctx = make_context(mock_api_client, user_teams=only)
        mock_api_client.list_members.return_value = []
        await TeamTool(ctx).execute({"action": "team_members"}, ctx)
        mock_api_client.list_members.assert_called_once_with(team_id="aaa-111")

    @pytest.mark.parametrize("query", ["aaa-111", "dEvElOpMeNt", " dvpt "])
    async def test_selects_team_by_exact_id_name_or_prefix(
        self, tool, context, mock_api_client, query
    ):
        mock_api_client.list_members.return_value = []
        await tool.execute({"action": "team_members", "team_query": query}, context)
        mock_api_client.list_members.assert_called_once_with(team_id="aaa-111")

    # Retargeted (ALY-16 BR-02): a whitespace query is the no-query case and
    # now resolves the API default team through the cascade.
    async def test_whitespace_query_uses_the_default_team(
        self, tool, context, mock_api_client
    ):
        mock_api_client.get_default_team.return_value = _team(
            "bbb-222", "Marketing", "MKTG"
        )
        mock_api_client.list_members.return_value = []
        await tool.execute({"action": "team_members", "team_query": "  "}, context)
        mock_api_client.list_members.assert_called_once_with(team_id="bbb-222")

    async def test_partial_query_raises_with_suggestions_and_no_api_call(
        self, tool, context, mock_api_client
    ):
        with pytest.raises(ValueError) as raised:
            await tool.execute({"action": "team_members", "team_query": "Dev"}, context)
        assert "Did you mean" in str(raised.value)
        assert "Development [DVPT]" in str(raised.value)
        mock_api_client.list_members.assert_not_called()


RULE_TEXT = (
    "Team follows the project for project, epic, spec and task calls; the "
    "default team is used only to create projects and for memories, todos, "
    "user config, skills and API catalog writes without team_id."
)


def test_default_team_rule_equals_the_shared_text():
    assert DEFAULT_TEAM_RULE == RULE_TEXT


def _team(team_id: str, name: str, prefix: str) -> dict:
    return {"id": team_id, "name": name, "prefix": prefix}


@pytest.fixture()
def put_echoes_team(mock_api_client):
    """PUT default-team answers with the team it was given (API contract)."""
    by_id = {t["id"]: t for t in SAMPLE_TEAMS}
    mock_api_client.set_default_team.side_effect = lambda team_id: dict(by_id[team_id])
    return mock_api_client


def _no_session_team(context, api) -> None:
    # Retargeted (ALY-16 AC-15): the session-team shim is gone entirely.
    assert not hasattr(context, "active_team_id")


class TestTeamSetDefault:
    """[BR-04] / [AC-06]: exact match, then PUT /user-settings/default-team."""

    @pytest.mark.parametrize(
        ("query", "team_id"),
        [
            ("Development", "aaa-111"),
            ("dEvElOpMeNt", "aaa-111"),
            ("MKTG", "bbb-222"),
            ("mktg", "bbb-222"),
            ("aaa-111", "aaa-111"),
            (" Marketing ", "bbb-222"),
        ],
    )
    async def test_exact_query_puts_the_default_team(
        self, tool, context, put_echoes_team, query, team_id
    ):
        await tool.execute({"action": "team_set_default", "team_query": query}, context)
        put_echoes_team.set_default_team.assert_called_once_with(team_id)

    async def test_reports_new_default_and_what_it_is_used_for(
        self, tool, context, put_echoes_team
    ):
        result = await tool.execute(
            {"action": "team_set_default", "team_query": "MKTG"}, context
        )
        content = result["content"][0]["text"]
        assert content.startswith("Default team set to **Marketing** [MKTG]")
        assert "`bbb-222`" in content
        assert RULE_TEXT in content
        assert "deprecated" not in content.lower()

    async def test_reports_the_team_the_api_returned(
        self, tool, context, mock_api_client
    ):
        mock_api_client.set_default_team.return_value = _team(
            "aaa-111", "Development (renamed)", "DVPT"
        )
        result = await tool.execute(
            {"action": "team_set_default", "team_query": "aaa-111"}, context
        )
        assert "Development (renamed)" in result["content"][0]["text"]

    async def test_no_session_team_after_set_default(
        self, tool, context, put_echoes_team
    ):
        await tool.execute(
            {"action": "team_set_default", "team_query": "Development"}, context
        )
        _no_session_team(context, put_echoes_team)

    @pytest.mark.parametrize("query", ["market", "Finance"])
    async def test_non_exact_query_raises_and_puts_nothing(
        self, tool, context, mock_api_client, query
    ):
        with pytest.raises(ValueError) as raised:
            await tool.execute(
                {"action": "team_set_default", "team_query": query}, context
            )
        assert "Marketing [MKTG]" in str(raised.value)
        mock_api_client.set_default_team.assert_not_called()

    async def test_partial_query_lists_did_you_mean(self, tool, context):
        with pytest.raises(ValueError) as raised:
            await tool.execute(
                {"action": "team_set_default", "team_query": "market"}, context
            )
        assert "Did you mean" in str(raised.value)

    async def test_no_match_names_the_query(self, tool, context):
        with pytest.raises(ValueError) as raised:
            await tool.execute(
                {"action": "team_set_default", "team_query": "Finance"}, context
            )
        assert "No team matches 'Finance' exactly" in str(raised.value)

    @pytest.mark.parametrize("query", [None, "   ", "\t\n"])
    async def test_missing_query_raises_and_puts_nothing(
        self, tool, context, mock_api_client, query
    ):
        payload = {"action": "team_set_default"}
        if query is not None:
            payload["team_query"] = query
        with pytest.raises(ValueError) as raised:
            await tool.execute(payload, context)
        message = str(raised.value)
        assert "Missing `team_query`" in message
        assert "team_set_default" in message
        assert "Development [DVPT]" in message
        assert "No team matches" not in message
        mock_api_client.set_default_team.assert_not_called()

    @pytest.mark.parametrize(
        ("status", "code", "api_message"),
        [
            (400, "VALIDATION_FAILED", "team_id must be a UUID"),
            (403, "TEAM_NOT_MEMBER", "You are not a member of this team"),
        ],
    )
    async def test_api_failure_is_a_tool_error_with_the_api_message(
        self, tool, context, mock_api_client, status, code, api_message
    ):
        mock_api_client.set_default_team.side_effect = AllyeApiError(
            f"HTTP {status} calling /api/user-settings/default-team: {api_message}",
            status_code=status,
            code=code,
            api_message=api_message,
            details={"team_id": "aaa-111"},
        )
        with pytest.raises(ValueError) as raised:
            await tool.execute(
                {"action": "team_set_default", "team_query": "Development"}, context
            )
        message = str(raised.value)
        assert message.startswith("Could not set the default team")
        assert api_message in message
        assert code in message
        assert "not changed" in message

    async def test_auth_boundary_error_propagates(self, tool, context, mock_api_client):
        error = McpHttpError(503, "MCP_AUTH_UNAVAILABLE", "unavailable")
        mock_api_client.set_default_team.side_effect = error
        with pytest.raises(McpHttpError) as raised:
            await tool.execute(
                {"action": "team_set_default", "team_query": "Development"}, context
            )
        assert raised.value is error

    async def test_query_longer_than_200_chars_is_rejected(
        self, tool, context, mock_api_client
    ):
        mock_api_client.reset_mock()
        with pytest.raises(Exception):
            await tool.execute(
                {"action": "team_set_default", "team_query": "x" * 201}, context
            )
        assert mock_api_client.mock_calls == []

    async def test_no_match_renders_query_as_truncated_repr(self, tool, context):
        query = "evil\nline" + "z" * 150
        with pytest.raises(ValueError) as raised:
            await tool.execute(
                {"action": "team_set_default", "team_query": query}, context
            )
        message = str(raised.value)
        assert repr(query)[:64] in message
        assert repr(query)[:65] not in message
        assert "evil\nline" not in message


class TestTeamSwitchAlias:
    """[BR-05] / [AC-07]: deprecated alias of team_set_default."""

    # Retargeted (ALY-16 BR-05): these used to assert the removed session
    # setter; they now assert the PUT and the response text.
    @pytest.mark.parametrize(
        ("query", "team_id"),
        [
            ("Development", "aaa-111"),
            ("MKTG", "bbb-222"),
            ("mktg", "bbb-222"),
            ("MARKETING", "bbb-222"),
            ("aaa-111", "aaa-111"),
        ],
    )
    async def test_switch_puts_the_default_team(
        self, tool, context, put_echoes_team, query, team_id
    ):
        await tool.execute({"action": "team_switch", "team_query": query}, context)
        put_echoes_team.set_default_team.assert_called_once_with(team_id)

    async def test_response_starts_with_deprecation_note(
        self, tool, context, put_echoes_team
    ):
        result = await tool.execute(
            {"action": "team_switch", "team_query": "Development"}, context
        )
        content = result["content"][0]["text"]
        first_paragraph = content.split("\n\n")[0]
        assert first_paragraph.startswith("Deprecated: `team_switch`")
        assert "team_set_default" in first_paragraph
        assert (
            "default team changed for all of your sessions in this tenant"
            in first_paragraph
        )
        # Same report as team_set_default after the note.
        assert "Default team set to **Development** [DVPT]" in content
        assert RULE_TEXT in content

    async def test_switch_does_no_session_team(self, tool, context, put_echoes_team):
        await tool.execute({"action": "team_switch", "team_query": "MKTG"}, context)
        _no_session_team(context, put_echoes_team)

    async def test_partial_name_raises_and_puts_nothing(
        self, tool, context, mock_api_client
    ):
        with pytest.raises(ValueError) as raised:
            await tool.execute(
                {"action": "team_switch", "team_query": "market"}, context
            )
        assert "Did you mean" in str(raised.value)
        assert "Marketing [MKTG]" in str(raised.value)
        mock_api_client.set_default_team.assert_not_called()

    async def test_missing_query(self, tool, context, mock_api_client):
        with pytest.raises(ValueError) as raised:
            await tool.execute({"action": "team_switch"}, context)
        assert "Missing `team_query`" in str(raised.value)
        mock_api_client.set_default_team.assert_not_called()

    async def test_api_failure_is_a_tool_error(self, tool, context, mock_api_client):
        mock_api_client.set_default_team.side_effect = AllyeApiError(
            "HTTP 403 calling /api/user-settings/default-team: not a member",
            status_code=403,
            code="TEAM_NOT_MEMBER",
            api_message="not a member",
        )
        with pytest.raises(ValueError) as raised:
            await tool.execute({"action": "team_switch", "team_query": "MKTG"}, context)
        assert "Could not set the default team" in str(raised.value)


class TestTeamRejectsUnknownFields:
    @pytest.mark.parametrize("action", ["team_switch", "team_set_default"])
    @pytest.mark.parametrize("field", ["teamId", "team_id"])
    async def test_unknown_field_raises_and_calls_no_api(
        self, context, mock_api_client, field, action
    ):
        tool = TeamTool(context)
        mock_api_client.reset_mock()
        with pytest.raises(ValueError) as raised:
            await tool.execute(
                {"action": action, "team_query": "MKTG", field: "x"}, context
            )
        message = str(raised.value)
        assert repr(field) in message
        assert "Allowed fields: `action`, `team_query`" in message
        assert mock_api_client.mock_calls == []
        assert not hasattr(context, "active_team_id")


class TestTeamList:
    async def test_list_teams(self, tool, context):
        result = await tool.execute({"action": "team_list"}, context)
        content = result["content"][0]["text"]
        assert "Development" in content
        assert "Marketing" in content

    # Retargeted (ALY-16 AC-08): the marker comes from the API default team
    # (there is no session team), and the tip names team_set_default.
    async def test_list_marks_the_api_default_team(
        self, tool, context, mock_api_client
    ):
        mock_api_client.get_default_team.return_value = _team(
            "bbb-222", "Marketing", "MKTG"
        )
        result = await tool.execute({"action": "team_list"}, context)
        content = result["content"][0]["text"]
        assert "  > Marketing [MKTG]: bbb-222 <- default" in content
        assert "  - Development [DVPT]: aaa-111" in content
        assert "Development [DVPT]: aaa-111 <- default" not in content
        assert mock_api_client.get_default_team.call_count == 1

    async def test_list_without_default_marks_nothing(self, tool, context):
        result = await tool.execute({"action": "team_list"}, context)
        content = result["content"][0]["text"]
        assert "<- default" not in content
        assert ">" not in content

    async def test_list_tip_names_team_set_default(self, tool, context):
        result = await tool.execute({"action": "team_list"}, context)
        content = result["content"][0]["text"]
        assert (
            "Use `team_set_default` to set your default team; `team_current` "
            "shows it." in content
        )
        assert "team_switch" not in content

    async def test_list_default_read_failure_still_lists(
        self, tool, context, mock_api_client
    ):
        mock_api_client.get_default_team.side_effect = AllyeApiError(
            "HTTP 400 calling x: bad", status_code=400, code="BAD"
        )
        result = await tool.execute({"action": "team_list"}, context)
        content = result["content"][0]["text"]
        assert "Development [DVPT]: aaa-111" in content
        assert "<- default" not in content

    async def test_list_auth_boundary_error_propagates(
        self, tool, context, mock_api_client
    ):
        error = McpHttpError(503, "MCP_AUTH_UNAVAILABLE", "unavailable")
        mock_api_client.get_default_team.side_effect = error
        with pytest.raises(McpHttpError) as raised:
            await tool.execute({"action": "team_list"}, context)
        assert raised.value is error


class TestTeamCurrent:
    """[BR-06] / [AC-08]: the API default team plus the rule text."""

    # Retargeted (ALY-16 AC-08): team_current reads the API default team
    # instead of the session shims.
    async def test_reports_the_api_default_team_and_the_rule(
        self, tool, context, mock_api_client
    ):
        mock_api_client.get_default_team.return_value = _team(
            "bbb-222", "Marketing", "MKTG"
        )
        result = await tool.execute({"action": "team_current"}, context)
        content = result["content"][0]["text"]
        assert "Default team: **Marketing** [MKTG] (`bbb-222`)" in content
        assert RULE_TEXT in content

    async def test_reports_none_and_the_rule_without_a_default(
        self, tool, context, mock_api_client
    ):
        mock_api_client.get_default_team.return_value = None
        result = await tool.execute({"action": "team_current"}, context)
        content = result["content"][0]["text"]
        assert "Default team: none" in content
        assert "team_set_default" in content
        assert RULE_TEXT in content

    async def test_reads_the_api_on_every_call(self, tool, context, mock_api_client):
        mock_api_client.get_default_team.return_value = _team(
            "aaa-111", "Development", "DVPT"
        )
        first = await tool.execute({"action": "team_current"}, context)
        mock_api_client.get_default_team.return_value = _team(
            "bbb-222", "Marketing", "MKTG"
        )
        second = await tool.execute({"action": "team_current"}, context)
        assert mock_api_client.get_default_team.call_count == 2
        assert "Development" in first["content"][0]["text"]
        assert "Marketing" in second["content"][0]["text"]

    async def test_api_failure_is_a_tool_error(self, tool, context, mock_api_client):
        mock_api_client.get_default_team.side_effect = AllyeApiError(
            "HTTP 400 calling x: bad", status_code=400, code="BAD", api_message="bad"
        )
        with pytest.raises(ValueError) as raised:
            await tool.execute({"action": "team_current"}, context)
        assert "Could not read your default team" in str(raised.value)


class TestTeamHelp:
    async def test_help_documents_team_set_default_not_team_switch(self, tool, context):
        result = await tool.execute({"action": "team_help"}, context)
        content = result["content"][0]["text"]
        assert "`team_set_default`" in content
        assert "team_switch" not in content
        assert RULE_TEXT in content


class TestTeamRehydration:
    """Lazy rehydration self-heals a cold session (Bugs 1/C/D)."""

    async def test_team_list_self_heals_when_teams_empty(
        self, make_context, mock_api_client
    ):
        mock_api_client.get_profile.return_value = {
            "teams": [{"id": "aaa-111", "name": "Development", "prefix": "DVPT"}]
        }
        ctx = make_context(mock_api_client, user_teams=[])
        tool = TeamTool(ctx)

        result = await tool.execute({"action": "team_list"}, ctx)
        content = result["content"][0]["text"]
        assert "Development" in content
        assert "No teams available" not in content
        # Retargeted (ALY-16 BR-01): rehydration refreshes memberships only;
        # the single team is resolved per call, never stored.
        assert ctx.user_teams == [
            {"id": "aaa-111", "name": "Development", "prefix": "DVPT"}
        ]
        assert not hasattr(ctx, "active_team_id")

    async def test_multi_team_not_autoactivated_on_rehydrate(
        self, make_context, mock_api_client
    ):
        mock_api_client.get_profile.return_value = {"teams": SAMPLE_TEAMS}
        ctx = make_context(mock_api_client, user_teams=[])

        await ensure_teams_loaded(ctx)

        assert len(ctx.user_teams) == 2
        assert not hasattr(ctx, "active_team_id")

    @pytest.mark.parametrize("teams", [SAMPLE_TEAMS, [SAMPLE_TEAMS[0]]])
    async def test_refresh_selects_and_restores_nothing(
        self, make_context, mock_api_client, teams
    ):
        mock_api_client.get_profile.return_value = {"teams": teams}
        ctx = make_context(mock_api_client, user_teams=[])

        await ensure_teams_loaded(ctx)

        assert ctx.user_teams == teams
        assert not hasattr(ctx, "active_team_id")
        mock_api_client.get_default_team.assert_not_called()

    async def test_membership_refresh_failure_propagates_to_http_boundary(
        self, make_context, mock_api_client
    ):
        error = McpHttpError(
            503,
            "MCP_AUTH_UNAVAILABLE",
            "The authorization service is unavailable.",
        )
        mock_api_client.get_profile.side_effect = error
        ctx = make_context(mock_api_client, user_teams=SAMPLE_TEAMS)
        with pytest.raises(McpHttpError) as caught:
            await TeamTool(ctx).execute({"action": "team_current"}, ctx)
        assert caught.value is error
