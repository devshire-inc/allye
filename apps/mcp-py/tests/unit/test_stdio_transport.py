# SPDX-License-Identifier: Elastic-2.0
"""STDIO transport error framing (ALY-25.4, BR-03 extension)."""

from __future__ import annotations

import io
import json
import sys

import pytest

from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.interface.transports import StdIoTransport


class _Server:
    def __init__(self, error):
        self.error = error

    async def handle(self, _request):
        raise self.error


async def _serve(monkeypatch, error):
    request = json.dumps({"jsonrpc": "2.0", "id": 7, "method": "tools/call"}) + "\n"
    out = io.StringIO()
    monkeypatch.setattr(sys, "stdin", io.StringIO(request))
    monkeypatch.setattr(sys, "stdout", out)
    transport = StdIoTransport(_Server(error))
    import asyncio

    task = asyncio.create_task(transport.serve_forever())
    for _ in range(100):
        if out.getvalue():
            break
        await asyncio.sleep(0.02)
    task.cancel()
    try:
        await task
    except asyncio.CancelledError:
        pass
    return json.loads(out.getvalue().splitlines()[0])


@pytest.mark.asyncio
async def test_mcp_http_error_adds_code_request_id_and_retryable(monkeypatch):
    error = McpHttpError(503, "ALLYE_API_TIMEOUT", "timed out", request_id="rid-9")
    response = await _serve(monkeypatch, error)

    assert response["id"] == 7
    assert response["error"]["code"] == -32000
    assert response["error"]["message"] == "timed out"
    assert response["error"]["data"] == {
        "code": "ALLYE_API_TIMEOUT",
        "requestId": "rid-9",
        "retryable": True,
    }


@pytest.mark.asyncio
async def test_other_exceptions_keep_the_plain_shape(monkeypatch):
    response = await _serve(monkeypatch, RuntimeError("boom"))
    assert response["error"] == {"code": -32000, "message": "boom"}
