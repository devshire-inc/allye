# SPDX-License-Identifier: Elastic-2.0
"""Tests for allye_mcp.application.tool_base."""

from __future__ import annotations

import logging
from typing import ClassVar
from unittest.mock import MagicMock

import pytest
from pydantic import ConfigDict

from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.infrastructure.config import Settings
from allye_mcp.infrastructure.context import AppContext

from allye_mcp.application.tool_base import (
    ResolvedTeam,
    TeamResolutionError,
    Tool,
    ToolRequest,
    format_team_choices,
    resolve_team_id,
    sanitize_null,
    sanitize_null_list,
    unknown_fields_error,
)

# ── sanitize_null ──────────────────────────────────────────────────────


class TestSanitizeNull:
    """Test sanitize_null() helper."""

    def test_returns_none_for_string_null(self):
        assert sanitize_null("null") is None

    def test_returns_none_for_string_none(self):
        assert sanitize_null("None") is None

    def test_returns_none_for_empty_string(self):
        assert sanitize_null("") is None

    def test_passes_through_valid_string(self):
        assert sanitize_null("hello") == "hello"

    def test_passes_through_none(self):
        assert sanitize_null(None) is None

    def test_passes_through_integer(self):
        assert sanitize_null(42) == 42

    def test_passes_through_list(self):
        assert sanitize_null([1, 2]) == [1, 2]


# ── sanitize_null_list ─────────────────────────────────────────────────


class TestSanitizeNullList:
    """Test sanitize_null_list() helper."""

    def test_returns_none_for_string_null(self):
        assert sanitize_null_list("null") is None  # type: ignore

    def test_returns_none_for_string_none(self):
        assert sanitize_null_list("None") is None  # type: ignore

    def test_returns_none_for_empty_string(self):
        assert sanitize_null_list("") is None  # type: ignore

    def test_filters_null_items_from_list(self):
        assert sanitize_null_list(["a", "null", "b", "None", "", "c"]) == [
            "a",
            "b",
            "c",
        ]

    def test_passes_through_clean_list(self):
        assert sanitize_null_list(["a", "b"]) == ["a", "b"]

    def test_passes_through_none(self):
        assert sanitize_null_list(None) is None

    def test_passes_through_non_list_non_string(self):
        # Non-list, non-"null" values are returned as-is
        assert sanitize_null_list(42) == 42  # type: ignore


# ── ToolRequest ────────────────────────────────────────────────────────


class TestToolRequest:
    """Test ToolRequest base model."""

    def test_accepts_empty_dict(self):
        req = ToolRequest.model_validate({})
        assert req is not None

    def test_ignores_extra_fields(self):
        # ConfigDict(extra="ignore")
        req = ToolRequest.model_validate({"unknown_field": "value"})
        assert not hasattr(req, "unknown_field")


# ── resolve_team_id (ALY-16 BR-02 cascade) ────────────────────────


TEAM_A = {
    "id": "aaaaaaaa-0000-0000-0000-00000000000a",
    "name": "Alpha",
    "prefix": "ALP",
}
TEAM_B = {"id": "bbbbbbbb-0000-0000-0000-00000000000b", "name": "Beta", "prefix": "BET"}


class TestResolveTeamId:
    """Retargeted: explicit → API default team → only team → tool error."""

    def _ctx(self, *, teams=None, default=None, profile=None):
        api = MagicMock()
        if isinstance(default, Exception):
            api.get_default_team.side_effect = default
        else:
            api.get_default_team.return_value = default
        api.get_profile.return_value = profile
        return AppContext(
            settings=Settings(),
            logger=logging.getLogger("test.tool_base"),
            api_client=api,
            user_teams=list(teams or []),
        )

    async def test_explicit_member_wins_without_any_api_call(self):
        ctx = self._ctx(teams=[TEAM_A, TEAM_B], default=TEAM_B)
        team = await resolve_team_id(ctx, TEAM_A["id"].upper())
        assert team == ResolvedTeam(TEAM_A["id"], "Alpha", "ALP", "explicit")
        ctx.api_client.get_default_team.assert_not_called()
        ctx.api_client.get_profile.assert_not_called()

    async def test_explicit_non_member_is_a_tool_error_listing_teams(self):
        # The cache misses, the refreshed memberships still miss → BR-02 error.
        ctx = self._ctx(teams=[TEAM_A, TEAM_B], profile={"teams": [TEAM_A, TEAM_B]})
        with pytest.raises(TeamResolutionError) as raised:
            await resolve_team_id(ctx, "cccccccc-0000-0000-0000-00000000000c")
        message = str(raised.value)
        assert "not one of your teams" in message
        assert f"Alpha [ALP] ({TEAM_A['id']})" in message
        assert f"Beta [BET] ({TEAM_B['id']})" in message
        assert "team_set_default" in message and "team_id" in message
        assert ctx.api_client.get_profile.call_count == 1
        ctx.api_client.get_default_team.assert_not_called()

    async def test_explicit_team_missing_from_a_stale_cache_is_refreshed_once(self):
        # Retargeted: a stale cache must not reject a valid team.
        ctx = self._ctx(teams=[TEAM_A], profile={"teams": [TEAM_A, TEAM_B]})
        team = await resolve_team_id(ctx, TEAM_B["id"])
        assert team == ResolvedTeam(TEAM_B["id"], "Beta", "BET", "explicit")
        assert ctx.api_client.get_profile.call_count == 1
        assert ctx.user_teams == [TEAM_A, TEAM_B]
        ctx.api_client.get_default_team.assert_not_called()

    async def test_explicit_team_with_empty_cache_is_checked_after_a_refresh(self):
        ctx = self._ctx(teams=[], profile={"teams": [TEAM_A]})
        team = await resolve_team_id(ctx, TEAM_A["id"])
        assert team.id == TEAM_A["id"] and team.source == "explicit"
        assert ctx.api_client.get_profile.call_count == 1
        ctx.api_client.get_default_team.assert_not_called()

    async def test_explicit_team_with_no_teams_after_refresh_is_an_error(self):
        ctx = self._ctx(teams=[], profile={"teams": []})
        with pytest.raises(TeamResolutionError) as raised:
            await resolve_team_id(ctx, TEAM_A["id"])
        assert TEAM_A["id"] in str(raised.value)
        assert "Next:" in str(raised.value)

    async def test_explicit_cache_hit_makes_no_api_call(self):
        ctx = self._ctx(teams=[TEAM_A, TEAM_B])
        await resolve_team_id(ctx, TEAM_B["id"])
        ctx.api_client.get_profile.assert_not_called()
        ctx.api_client.get_default_team.assert_not_called()

    async def test_membership_refresh_failure_is_a_tool_error(self):
        ctx = self._ctx(teams=[])
        ctx.api_client.get_profile.side_effect = AllyeApiError("boom", status_code=500)
        with pytest.raises(TeamResolutionError) as raised:
            await resolve_team_id(ctx, TEAM_A["id"])
        assert "could not load your teams" in str(raised.value).lower()
        assert "omit team_id" in str(raised.value)

    async def test_default_team_is_used_with_exactly_one_read(self, caplog):
        ctx = self._ctx(teams=[TEAM_A, TEAM_B], default=TEAM_B)
        with caplog.at_level(logging.INFO, logger="test.tool_base"):
            team = await resolve_team_id(ctx, None)
        assert team == ResolvedTeam(TEAM_B["id"], "Beta", "BET", "default")
        assert ctx.api_client.get_default_team.call_count == 1
        assert any(
            "team.resolved" in r.getMessage() and "default" in r.getMessage()
            for r in caplog.records
        )

    async def test_only_team_is_used_when_there_is_no_default(self):
        ctx = self._ctx(teams=[TEAM_A], default=None)
        team = await resolve_team_id(ctx, None)
        assert team == ResolvedTeam(TEAM_A["id"], "Alpha", "ALP", "single")
        assert ctx.api_client.get_default_team.call_count == 1

    async def test_several_teams_and_no_default_is_the_br02_error(self):
        ctx = self._ctx(teams=[TEAM_A, TEAM_B], default=None)
        with pytest.raises(TeamResolutionError) as raised:
            await resolve_team_id(ctx, None)
        message = str(raised.value)
        assert "No default team" in message
        assert f"Alpha [ALP] ({TEAM_A['id']})" in message
        assert "team.team_set_default" in message
        assert "team_id" in message
        assert ctx.api_client.get_default_team.call_count == 1

    async def test_non_dict_default_is_treated_as_no_default(self):
        ctx = self._ctx(teams=[TEAM_A], default=MagicMock())
        team = await resolve_team_id(ctx, None)
        assert team.source == "single"

    async def test_empty_membership_cache_is_refreshed_once_from_profile(self):
        ctx = self._ctx(teams=[], default=None, profile={"teams": [TEAM_A]})
        team = await resolve_team_id(ctx, None)
        assert team.source == "single" and team.id == TEAM_A["id"]
        assert ctx.api_client.get_profile.call_count == 1
        assert ctx.user_teams == [TEAM_A]

    async def test_no_teams_at_all_is_a_tool_error(self):
        ctx = self._ctx(teams=[], default=None, profile={"teams": []})
        with pytest.raises(TeamResolutionError, match="no teams"):
            await resolve_team_id(ctx, None)

    async def test_default_team_endpoint_failure_is_a_tool_error(self):
        ctx = self._ctx(
            teams=[TEAM_A, TEAM_B],
            default=AllyeApiError("boom", status_code=404, code="NOT_FOUND"),
        )
        with pytest.raises(TeamResolutionError) as raised:
            await resolve_team_id(ctx, None)
        message = str(raised.value)
        assert "default team" in message and "team_id" in message

    async def test_grant_errors_propagate(self):
        ctx = self._ctx(
            teams=[TEAM_A],
            default=McpHttpError(503, "MCP_AUTH_UNAVAILABLE", "down"),
        )
        with pytest.raises(McpHttpError):
            await resolve_team_id(ctx, None)

    def test_error_is_a_value_error_for_tool_envelopes(self):
        assert issubclass(TeamResolutionError, ValueError)

    def test_format_team_choices(self):
        assert format_team_choices([TEAM_A, "junk", {"id": "x", "name": "X"}]) == [
            f"  - Alpha [ALP] ({TEAM_A['id']})",
            "  - X (x)",
        ]


# ── Tool ABC ──────────────────────────────────────────────────────────


class TestToolABC:
    """Test Tool abstract base class."""

    def _make_tool(self):
        class DummyTool(Tool):
            name = "dummy"
            description = "A dummy tool for testing"

            async def run(self, payload, context):
                return {"content": [{"type": "text", "text": "ok"}]}

        return DummyTool()

    def test_schema_returns_name_and_description(self):
        tool = self._make_tool()
        schema = tool.schema()
        assert schema["name"] == "dummy"
        assert schema["description"] == "A dummy tool for testing"
        assert "inputSchema" in schema

    def test_schema_input_schema_is_json_schema(self):
        tool = self._make_tool()
        schema = tool.schema()
        # Should be a valid JSON Schema object
        assert isinstance(schema["inputSchema"], dict)
        assert schema["inputSchema"].get("type") == "object"

    async def test_execute_validates_and_runs(self):
        tool = self._make_tool()
        ctx = MagicMock()
        result = await tool.execute({}, ctx)
        assert result["content"][0]["text"] == "ok"

    async def test_execute_handles_none_arguments(self):
        tool = self._make_tool()
        ctx = MagicMock()
        result = await tool.execute(None, ctx)
        assert result["content"][0]["text"] == "ok"


# ── unknown_fields_error / reject_unknown_fields (contract C1) ─────────


class _StrictRequest(ToolRequest):
    model_config = ConfigDict(extra="forbid")
    action: str = "help"
    team_id: str | None = None


class TestUnknownFieldsError:
    def test_returns_none_when_all_fields_known(self):
        assert (
            unknown_fields_error(_StrictRequest, {"action": "x", "team_id": "t"}, "s")
            is None
        )

    def test_returns_none_for_empty_arguments(self):
        assert unknown_fields_error(_StrictRequest, {}, "strict") is None

    def test_names_unknown_field_allowed_fields_and_next_action(self):
        message = unknown_fields_error(_StrictRequest, {"bogus": 1}, "strict")
        assert message is not None
        assert "'bogus'" in message
        assert "strict" in message
        assert "Allowed fields: `action`, `team_id`" in message
        assert "Next: remove or rename the field and retry" in message
        assert "did you mean" not in message

    def test_suggests_snake_case_for_camel_case_key(self):
        message = unknown_fields_error(_StrictRequest, {"teamId": "t"}, "strict")
        assert message is not None
        assert "'teamId'" in message
        assert "did you mean `team_id`?" in message

    def test_lists_every_unknown_field(self):
        message = unknown_fields_error(_StrictRequest, {"a": 1, "b": 2}, "strict")
        assert message is not None
        assert "'a'" in message and "'b'" in message

    def test_unknown_key_is_repr_truncated_to_64_chars(self):
        key = "x\n" + "y" * 500
        message = unknown_fields_error(_StrictRequest, {key: 1}, "strict")
        assert message is not None
        assert repr(key)[:64] in message
        assert repr(key)[:65] not in message
        assert "\n" not in message.split("Allowed fields")[0]

    def test_lists_at_most_ten_unknown_keys(self):
        arguments = {f"k{i:02d}": i for i in range(13)}
        message = unknown_fields_error(_StrictRequest, arguments, "strict")
        assert message is not None
        assert "'k09'" in message
        assert "'k10'" not in message
        assert "(+3 more)" in message
        assert "Allowed fields: `action`, `team_id`" in message

    def test_camel_hint_kept_with_repr_rendering(self):
        message = unknown_fields_error(_StrictRequest, {"teamId": 1}, "strict")
        assert message is not None
        assert "'teamId' (did you mean `team_id`?)" in message

    def test_only_top_level_keys_are_inspected(self):
        assert (
            unknown_fields_error(_StrictRequest, {"team_id": {"nested": "x"}}, "strict")
            is None
        )


class TestRejectUnknownFieldsFlag:
    def _make_tool(self, strict: bool):
        calls = []

        class StrictTool(Tool):
            name = "strict"
            description = "strict"
            request_model = _StrictRequest
            reject_unknown_fields: ClassVar[bool] = strict

            async def run(self, payload, context):
                calls.append(payload)
                return {"content": [{"type": "text", "text": "ok"}]}

        return StrictTool(), calls

    def test_flag_defaults_to_false(self):
        assert Tool.reject_unknown_fields is False

    async def test_strict_tool_raises_before_validation_and_run(self):
        tool, calls = self._make_tool(strict=True)
        with pytest.raises(ValueError) as raised:
            await tool.execute({"teamId": "t"}, MagicMock())
        assert "did you mean `team_id`?" in str(raised.value)
        assert calls == []

    async def test_strict_tool_runs_with_known_fields(self):
        tool, calls = self._make_tool(strict=True)
        result = await tool.execute({"team_id": "t"}, MagicMock())
        assert result["content"][0]["text"] == "ok"
        assert len(calls) == 1

    async def test_non_strict_tool_keeps_pydantic_behavior(self):
        tool, calls = self._make_tool(strict=False)
        with pytest.raises(Exception) as raised:
            await tool.execute({"teamId": "t"}, MagicMock())
        assert "did you mean" not in str(raised.value)
        assert calls == []
