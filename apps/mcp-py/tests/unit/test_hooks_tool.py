from __future__ import annotations

import logging

import pytest

from allye_mcp.application.tool_registry import build_default_registry
from allye_mcp.application.tools.hooks import HooksTool
from allye_mcp.infrastructure.allye_api.client import (
    AllyeApiClient,
    AllyeApiError,
)
from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.infrastructure.request_context import _session_store, request_scope
from tests.unit.test_infra_client import (
    RotatingServiceCredentials,
    _api_server,
    _delegated_principal,
)

CHALLENGE = "0123456789abcdef" * 4
LEAK = "alyh_" + "Z" * 43
VERIFIER_LIKE = "f" * 64
PAIRED = {
    "pairingCode": "alyp_" + "c" * 32,
    "expiresAt": "2026-10-23T12:00:00.000Z",
    "email": "dev@example.com",
    "tenantName": "Acme Org",
    "deviceName": "my laptop",
}
VALID = {
    "action": "hooks_pair_start",
    "challenge": CHALLENGE,
    "device_name": "my laptop",
}


@pytest.fixture()
def context(make_context, mock_api_client):
    return make_context(mock_api_client, default_team="team-1")


@pytest.fixture()
def tool(context):
    return HooksTool(context)


class TestPairStart:
    async def test_calls_the_client_once_and_renders_the_five_fields(
        self, tool, context, mock_api_client
    ):
        mock_api_client.start_hook_pairing.return_value = PAIRED
        result = await tool.execute(VALID, context)
        mock_api_client.start_hook_pairing.assert_called_once_with(
            CHALLENGE, "my laptop", "claude-code"
        )
        out = result["content"][0]["text"]
        for value in PAIRED.values():
            assert value in out
        assert "/allye:hooks" in out
        assert "not a credential" in out

    async def test_extra_response_fields_are_not_rendered_or_logged(
        self, tool, context, mock_api_client, caplog
    ):
        mock_api_client.start_hook_pairing.return_value = {
            **PAIRED,
            "token": LEAK,
            "verifier": VERIFIER_LIKE,
            "note": LEAK,
        }
        with caplog.at_level(logging.DEBUG):
            result = await tool.execute(VALID, context)
        out = result["content"][0]["text"]
        assert LEAK not in out and VERIFIER_LIKE not in out
        assert "token" not in out.lower().replace("credential", "")
        assert LEAK not in caplog.text and VERIFIER_LIKE not in caplog.text

    async def test_missing_fields_in_the_response_do_not_crash(
        self, tool, context, mock_api_client
    ):
        mock_api_client.start_hook_pairing.return_value = {}
        result = await tool.execute(VALID, context)
        assert "Pairing code: ?" in result["content"][0]["text"]


class TestPerKind:
    @pytest.mark.parametrize(
        ("kind", "name", "command"),
        [
            ("claude-code", "Claude Code", "/allye:hooks"),
            ("codex", "Codex", None),
            ("opencode", "OpenCode", None),
        ],
    )
    async def test_sends_the_kind_and_words_the_next_step_and_429_for_it(
        self, tool, context, mock_api_client, kind, name, command
    ):
        args = {**VALID, "client_kind": kind}
        mock_api_client.start_hook_pairing.return_value = PAIRED
        result = await tool.execute(args, context)
        mock_api_client.start_hook_pairing.assert_called_once_with(
            CHALLENGE, "my laptop", kind
        )
        out = result["content"][0]["text"]
        for value in PAIRED.values():
            assert value in out
        next_step = out[out.index("Next:") :]
        assert name in next_step

        mock_api_client.start_hook_pairing.side_effect = AllyeApiError(
            "HTTP 429", status_code=429
        )
        with pytest.raises(ValueError) as raised:
            await tool.execute(args, context)
        refusal = str(raised.value)
        assert "pairing command" in refusal
        if kind == "claude-code":
            assert next_step == (
                "Next: run the finish step of your plugin's pairing command "
                "(`/allye:hooks` in Claude Code) with this code."
            )
            assert refusal == (
                "Too many pairing attempts. Wait a few minutes and try again by "
                "running the plugin's pairing command (`/allye:hooks pair`) again."
            )
        for message in (next_step, refusal):
            if command:
                assert command in message
            else:
                assert "/allye:" not in message


class TestValidation:
    @pytest.mark.parametrize(
        ("override", "field"),
        [
            ({"challenge": "A" * 64}, "challenge"),
            ({"challenge": "a" * 63}, "challenge"),
            ({"challenge": "a" * 65}, "challenge"),
            ({"challenge": "a" * 64 + "\n"}, "challenge"),
            ({"challenge": "g" * 64}, "challenge"),
            ({"device_name": ""}, "device_name"),
            ({"device_name": "x" * 65}, "device_name"),
            ({"device_name": "bad/name"}, "device_name"),
            ({"device_name": "name\n"}, "device_name"),
            ({"client_kind": "pi"}, "client_kind"),
            ({"action": "hooks_exchange"}, "action"),
            ({"action": None}, "action"),
            ({"verifier": VERIFIER_LIKE}, "verifier"),
            ({"deviceName": "x"}, "deviceName"),
        ],
    )
    async def test_invalid_input_names_the_field_and_makes_no_call(
        self, tool, context, mock_api_client, override, field
    ):
        args = {**VALID, **override}
        args = {k: v for k, v in args.items() if v is not None}
        with pytest.raises(ValueError) as raised:
            await tool.execute(args, context)
        assert field in str(raised.value)
        mock_api_client.start_hook_pairing.assert_not_called()

    async def test_missing_action_makes_no_call(self, tool, context, mock_api_client):
        args = {k: v for k, v in VALID.items() if k != "action"}
        with pytest.raises(ValueError) as raised:
            await tool.execute(args, context)
        assert "action" in str(raised.value)
        mock_api_client.start_hook_pairing.assert_not_called()

    async def test_client_kind_defaults_to_claude_code(
        self, tool, context, mock_api_client
    ):
        mock_api_client.start_hook_pairing.return_value = PAIRED
        await tool.execute(VALID, context)
        assert mock_api_client.start_hook_pairing.call_args.args[2] == "claude-code"


class TestRefusals:
    @pytest.mark.parametrize("code", [None, "THROTTLED"])
    async def test_429_returns_the_wait_text(
        self, tool, context, mock_api_client, code
    ):
        mock_api_client.start_hook_pairing.side_effect = AllyeApiError(
            "HTTP 429", status_code=429, code=code, api_message="ThrottlerException"
        )
        with pytest.raises(ValueError) as raised:
            await tool.execute(VALID, context)
        message = str(raised.value)
        assert "Wait a few minutes" in message
        assert "ThrottlerException" not in message

    async def test_400_shows_the_api_message(self, tool, context, mock_api_client):
        mock_api_client.start_hook_pairing.side_effect = AllyeApiError(
            "HTTP 400",
            status_code=400,
            code="VALIDATION_FAILED",
            api_message="challenge must be a SHA-256 hex digest",
        )
        with pytest.raises(ValueError) as raised:
            await tool.execute(VALID, context)
        assert "challenge must be a SHA-256 hex digest" in str(raised.value)
        assert "pairing command again" in str(raised.value)

    async def test_mcp_only_403_adds_the_oauth_advice(
        self, tool, context, mock_api_client
    ):
        mock_api_client.start_hook_pairing.side_effect = AllyeApiError(
            "HTTP 403",
            status_code=403,
            code="HOOK_PAIRING_MCP_ONLY",
            api_message="Pairing needs the OAuth MCP connection.",
        )
        with pytest.raises(ValueError) as raised:
            await tool.execute(VALID, context)
        message = str(raised.value)
        assert "Pairing needs the OAuth MCP connection." in message
        assert "OAuth" in message and "STDIO" in message

    async def test_auth_errors_propagate_as_for_every_tool(
        self, tool, context, mock_api_client
    ):
        mock_api_client.start_hook_pairing.side_effect = McpHttpError(
            403, "MCP_FORBIDDEN", "The MCP operation is not permitted."
        )
        with pytest.raises(McpHttpError):
            await tool.execute(VALID, context)


class TestThroughTheRealClient:
    """Refusals travel the real client error path ([D-34])."""

    def setup_method(self):
        _session_store.clear()

    def teardown_method(self):
        _session_store.clear()

    async def _run(self, make_context, response):
        with _api_server([response]) as (base_url, captured):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            ctx = make_context(client)
            with request_scope(_delegated_principal()):
                try:
                    out = await HooksTool(ctx).execute(VALID, ctx)
                    return out["content"][0]["text"], captured
                except ValueError as exc:
                    return str(exc), captured

    async def test_403_mcp_only_keeps_the_api_message(self, make_context):
        body = {
            "error": {
                "message": {
                    "code": "HOOK_PAIRING_MCP_ONLY",
                    "message": "Use the OAuth MCP.",
                }
            }
        }
        message, captured = await self._run(
            make_context, (403, body, "application/json")
        )
        assert "Use the OAuth MCP." in message
        assert "MCP_FORBIDDEN" not in message
        assert len(captured) == 1

    async def test_429_without_a_code_returns_the_wait_text(self, make_context):
        message, captured = await self._run(
            make_context, (429, {"message": "ThrottlerException"}, "application/json")
        )
        assert "Wait a few minutes" in message
        assert len(captured) == 1

    async def test_success_renders_only_the_whitelist(self, make_context, caplog):
        body = {"data": {**PAIRED, "token": LEAK}}
        with caplog.at_level(logging.DEBUG):
            message, captured = await self._run(
                make_context, (201, body, "application/json")
            )
        assert PAIRED["pairingCode"] in message
        assert LEAK not in message
        assert LEAK not in caplog.text
        assert captured[0]["team"] is None


class TestRegistry:
    def test_hooks_is_listed_with_the_br04_description(
        self, make_context, mock_api_client
    ):
        ctx = make_context(mock_api_client, default_team="team-1")
        defs = {d["name"]: d for d in build_default_registry(ctx).list_definitions()}
        description = defs["hooks"]["description"]
        assert "not a credential" in description
        assert "asked to pair Allye hooks" in description
        for named in ("Claude Code", "Codex", "OpenCode"):
            assert named in description
        assert "plugin in that tool must offer the pairing" in description
        assert "/allye:hooks pair" in description
        field = defs["hooks"]["inputSchema"]["properties"]["client_kind"]
        assert field["enum"] == ["claude-code", "codex", "opencode"]
        assert field["default"] == "claude-code"
        assert "unchanged" in field["description"]
        assert "only when none is printed" in field["description"]
        assert "verifier" in description and "never passes through" in description
