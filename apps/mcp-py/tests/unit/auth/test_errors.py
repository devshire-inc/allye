# SPDX-License-Identifier: Elastic-2.0
"""McpHttpError contract (ALY-25.4, C3)."""

from __future__ import annotations

import pytest

from allye_mcp.infrastructure.auth.errors import McpHttpError


def test_positional_signature_is_unchanged():
    error = McpHttpError(403, "MCP_INSUFFICIENT_SCOPE", "no", "mcp:tools")
    assert error.status_code == 403
    assert error.required_scope == "mcp:tools"
    assert error.request_id is None
    assert error.cause is None
    assert error.reached_api is None


def test_503_is_retryable_and_others_are_not():
    assert McpHttpError(503, "ALLYE_API_UNAVAILABLE", "x").retryable is True
    assert McpHttpError(401, "MCP_GRANT_INVALID", "x").retryable is False
    assert McpHttpError(403, "MCP_FORBIDDEN", "x").retryable is False


def test_keyword_diagnostics_and_mutable_request_id():
    error = McpHttpError(
        503,
        "ALLYE_API_TIMEOUT",
        "x",
        request_id="rid-1",
        cause="read_timeout",
        reached_api=None,
    )
    assert (error.request_id, error.cause, error.reached_api) == (
        "rid-1",
        "read_timeout",
        None,
    )
    error.request_id = "rid-2"
    assert error.request_id == "rid-2"


def test_diagnostics_are_keyword_only():
    with pytest.raises(TypeError):
        McpHttpError(503, "X", "m", None, "rid")  # type: ignore[misc]


def test_status_set_is_unchanged():
    with pytest.raises(ValueError):
        McpHttpError(500, "X", "m")
