# SPDX-License-Identifier: Elastic-2.0
"""The ``hooks`` tool: starts an Allye hook pairing (ALY-194)."""

from __future__ import annotations

from typing import Annotated, ClassVar, Literal, Mapping, cast

from pydantic import ConfigDict, Field

from allye_mcp.application.presenters import text
from allye_mcp.application.tool_base import Tool, ToolRequest
from allye_mcp.domain._service_base import run_in_context
from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.infrastructure.context import AppContext

# [D-04] formats, checked before any network call.
ChallengeStr = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
DeviceNameStr = Annotated[str, Field(pattern=r"^[A-Za-z0-9 ._-]{1,64}$")]

ClientKind = Literal["claude-code", "codex", "opencode"]

# [BR-03] fixed text: the rate limiter's 429 carries no code or useful message.
_RATE_LIMITED = (
    "Too many pairing attempts. Wait a few minutes and try again by running "
    "the plugin's pairing command{command} again."
)
_MCP_ONLY_ADVICE = (
    "Next: connect the Allye MCP over OAuth (HTTP); a PAT-based STDIO "
    "connection cannot pair hooks."
)
_NEXT_STEP = (
    "Next: run the finish step of your plugin's pairing command "
    "({where}) with this code."
)
# [BR-02] the texts of one kind never name the command of another.
_NEXT_STEPS: Mapping[str, str] = {
    "claude-code": _NEXT_STEP.format(where="`/allye:hooks` in Claude Code"),
    "codex": _NEXT_STEP.format(where="in Codex"),
    "opencode": _NEXT_STEP.format(where="in OpenCode"),
}
_RATE_LIMITS: Mapping[str, str] = {
    "claude-code": _RATE_LIMITED.format(command=" (`/allye:hooks pair`)"),
    "codex": _RATE_LIMITED.format(command=""),
    "opencode": _RATE_LIMITED.format(command=""),
}


class HooksRequest(ToolRequest):
    model_config = ConfigDict(extra="forbid")
    action: Literal["hooks_pair_start"]
    challenge: ChallengeStr = Field(
        description=(
            "The challenge printed by the plugin's pairing command: 64 "
            "lowercase hex characters. Pass it unchanged."
        ),
    )
    device_name: DeviceNameStr = Field(
        description=(
            "The device name printed by the plugin's pairing command: 1 to 64 "
            "characters from letters, digits, space, `.`, `_` and `-`."
        ),
    )
    client_kind: ClientKind = Field(
        default="claude-code",
        description=(
            "`claude-code`, `codex` or `opencode`. Pass the kind printed by the "
            "plugin's pairing command, unchanged; use `claude-code` only when "
            "none is printed for Claude Code."
        ),
    )


def _field(data: Mapping[str, object], key: str) -> str:
    value = data.get(key)
    return str(value) if value is not None else "?"


class HooksTool(Tool):
    reject_unknown_fields: ClassVar[bool] = True

    def __init__(self, context: AppContext):
        self.name = "hooks"
        self.description = (
            "Start the pairing of Allye hooks. Action: `hooks_pair_start` "
            "(takes `challenge`, `device_name` and `client_kind` as printed by "
            "the plugin's pairing command and returns a pairing code, its expiry, your "
            "account email, your organization and the device name). The "
            "pairing code is not a credential: it is single-use and short-"
            "lived, and only the plugin can redeem it with a verifier that "
            "never passes through this MCP. Call this tool only when the user "
            "asked to pair Allye hooks. It serves Claude Code, Codex and "
            "OpenCode; the Allye plugin in that tool must offer the pairing "
            "(`/allye:hooks pair` in Claude Code)."
        )
        self.request_model = HooksRequest
        self._context = context

    async def run(self, payload: ToolRequest, context: AppContext):
        payload = cast(HooksRequest, payload)
        try:
            data = await run_in_context(
                context.api_client.start_hook_pairing,
                payload.challenge,
                payload.device_name,
                payload.client_kind,
            )
        except McpHttpError:
            raise
        except AllyeApiError as exc:
            raise ValueError(self._refusal(exc, payload.client_kind)) from None

        shown = data if isinstance(data, Mapping) else {}
        # [D-32]: five whitelisted fields plus fixed text; nothing else.
        return text(
            "Pairing started.\n\n"
            f"- Pairing code: {_field(shown, 'pairingCode')} "
            "(not a credential)\n"
            f"- Expires at: {_field(shown, 'expiresAt')}\n"
            f"- Account: {_field(shown, 'email')}\n"
            f"- Organization: {_field(shown, 'tenantName')}\n"
            f"- Device: {_field(shown, 'deviceName')}\n\n"
            f"{_NEXT_STEPS[payload.client_kind]}"
        )

    @staticmethod
    def _refusal(exc: AllyeApiError, client_kind: str) -> str:
        if exc.status_code == 429:
            return _RATE_LIMITS[client_kind]
        detail = exc.api_message or "The pairing was refused."
        if exc.status_code == 403 and exc.code == "HOOK_PAIRING_MCP_ONLY":
            return f"{detail} {_MCP_ONLY_ADVICE}"
        if exc.status_code == 400:
            return (
                f"{detail} Next: run the plugin's pairing command again and "
                "pass its output unchanged."
            )
        return f"Could not start the pairing: {detail}"
