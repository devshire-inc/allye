# SPDX-License-Identifier: Elastic-2.0
"""ALY-45.7: request-scoped credentials and content-free logging (AC-10).

In delegated mode the per-request credential is the caller's grant (sent as
``X-Allye-Grant-Id`` beside the service bearer), so "two tokens" are two
principals with different grants.

The ``kb`` tool runs over the real ``AllyeApiClient`` and ``HttpClient``
against a local HTTP server, so the headers asserted here are the ones that
reach the wire.
"""

from __future__ import annotations

import asyncio
import copy
import json
import logging
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from dataclasses import replace
from pathlib import Path
from typing import Any, Dict, List

import pytest

from allye_mcp.application.tools.kb import KbTool
from allye_mcp.infrastructure.allye_api.client import AllyeApiClient
from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.infrastructure.config import Settings
from allye_mcp.infrastructure.context import AppContext
from allye_mcp.infrastructure.logging import configure_logging
from allye_mcp.infrastructure.request_context import request_scope
from tests.unit.test_infra_client import (  # type: ignore[import-not-found]
    RotatingServiceCredentials,
    _api_server,
    _delegated_principal,
)

FIXTURES = Path(__file__).resolve().parent.parent / "fixtures" / "kb"
CONTRACT: Dict[str, Any] = json.loads((FIXTURES / "contract.json").read_text("utf-8"))
RESPONSES = CONTRACT["responses"]

BASE = "https://app.allye.app"
SHORT_A = "k7Xp3mQ9ab"
SHORT_B = "Hn4Rt8Wq2z"
SERVICE_TOKEN = "stale-service-token"

PAGE_SECRET = "PAGE-BODY-MUST-NOT-BE-LOGGED"
TITLE_SECRET = "TITLE-MUST-NOT-BE-LOGGED"
SIGNED_URL = "https://files.example/obj?X-Amz-Signature=SIGNED-URL-MUST-NOT-BE-LOGGED"
WRITE_SECRET = "WRITE-BODY-MUST-NOT-BE-LOGGED"
SLUG_SECRET = "slug-must-not-be-logged"


@pytest.fixture()
def restore_logging():
    """configure_logging changes global state: put it back after the test."""
    root = logging.getLogger()
    urllib3 = logging.getLogger("urllib3")
    saved = (root.handlers[:], root.level, urllib3.level)
    yield
    root.handlers[:] = saved[0]
    root.setLevel(saved[1])
    urllib3.setLevel(saved[2])


def page_body() -> Dict[str, Any]:
    page = copy.deepcopy(RESPONSES["KbPage"])
    page["title"] = TITLE_SECRET
    page["content_md"] = f"# {TITLE_SECRET}\n\n{PAGE_SECRET}\n\n[file]({SIGNED_URL})\n"
    return {"data": page}


def principal(grant: str):
    return replace(_delegated_principal(), grant_id=grant, user_id=f"user-{grant}")


def make_tool(base_url: str, logger: logging.Logger) -> KbTool:
    client = AllyeApiClient(
        base_url, None, service_credentials=RotatingServiceCredentials()
    )
    context = AppContext(
        settings=Settings(kb_base_url=BASE), logger=logger, api_client=client
    )
    return KbTool(context)


async def read_as(tool: KbTool, grant: str, page: str) -> Dict[str, Any]:
    with request_scope(principal(grant)):
        return await tool.execute({"action": "kb_read", "page": page}, tool._context)


async def test_concurrent_calls_use_only_their_own_credentials():
    ok = (200, page_body(), "application/json")
    with _api_server([ok], delay=0.15) as (base_url, captured):
        tool = make_tool(base_url, logging.getLogger("test.kb"))
        results = await asyncio.gather(
            read_as(tool, "grant-a", SHORT_A),
            read_as(tool, "grant-b", SHORT_B),
            read_as(tool, "grant-a", SHORT_A),
            read_as(tool, "grant-b", SHORT_B),
        )
    assert all(not result.get("isError") for result in results)
    # page + outline per read
    assert len(captured) == 8
    page_requests = [c for c in captured if not c["path"].endswith("/outline")]
    for request in page_requests:
        expected = "grant-a" if request["path"].endswith(SHORT_A) else "grant-b"
        assert request["grant"] == expected, request
    grants = [c["grant"] for c in captured]
    assert grants.count("grant-a") == 4 and grants.count("grant-b") == 4
    # the service credential is the only bearer; no user token is forwarded
    assert {c["authorization"] for c in captured} == {f"Bearer {SERVICE_TOKEN}"}
    assert all(c["team"] is None for c in captured)


async def test_a_call_outside_any_request_scope_carries_no_grant():
    ok = (200, page_body(), "application/json")
    with _api_server([ok]) as (base_url, captured):
        tool = make_tool(base_url, logging.getLogger("test.kb"))
        await tool.execute({"action": "kb_read", "page": SHORT_A}, tool._context)
    assert captured and all(c["grant"] is None for c in captured)


async def test_logs_never_carry_page_content_tokens_or_signed_urls(
    caplog, restore_logging
):
    # The server's own logging setup, at its most verbose level.
    configure_logging(level="DEBUG")
    logging.getLogger().addHandler(caplog.handler)
    caplog.set_level(logging.DEBUG)
    # An error body that (wrongly) carries page text and a signed URL.
    rejected = {
        "error": {
            "statusCode": 422,
            "message": {
                **CONTRACT["errors"]["KB_INVALID_CONTENT"],
                "details": {
                    "rule": "content.link_target",
                    "content_md": f"{PAGE_SECRET} {SIGNED_URL}",
                },
            },
        }
    }
    responses = [
        (200, page_body(), "application/json"),  # kb_read page
        (200, page_body(), "application/json"),  # kb_read outline
        (422, rejected, "application/json"),  # kb_create
        (500, {"error": {"message": PAGE_SECRET}}, "application/json"),  # kb_search
    ]
    with _api_server(responses) as (base_url, captured):
        tool = make_tool(base_url, logging.getLogger("test.kb"))
        with request_scope(principal("grant-a")):
            read = await tool.execute(
                {"action": "kb_read", "page": f"{BASE}/kb/ALY/{SLUG_SECRET}-{SHORT_A}"},
                tool._context,
            )
            refused = await tool.execute(
                {
                    "action": "kb_create",
                    "space": "ALY",
                    "title": TITLE_SECRET,
                    "content_md": WRITE_SECRET,
                },
                tool._context,
            )
            with pytest.raises(McpHttpError):
                await tool.execute(
                    {"action": "kb_search", "query": PAGE_SECRET}, tool._context
                )
    assert len(captured) == 4
    # the content did reach the agent (wrapped) ...
    assert PAGE_SECRET in read["content"][0]["text"]
    assert refused["isError"] is True
    assert PAGE_SECRET not in refused["content"][0]["text"]
    assert captured[2]["body"]["content_md"] == WRITE_SECRET
    # ... and never the logs
    logged = caplog.text + "".join(
        json.dumps(record.__dict__, default=str) for record in caplog.records
    )
    assert caplog.records, "the client should log its requests"
    for secret in (
        PAGE_SECRET,
        TITLE_SECRET,
        WRITE_SECRET,
        SIGNED_URL,
        "SIGNED-URL-MUST-NOT-BE-LOGGED",
        SLUG_SECRET,
        SERVICE_TOKEN,
        "Bearer ",
    ):
        assert secret not in logged, secret


@contextmanager
def _kb_server(body: Dict[str, Any]):
    """Answers every GET, POST and PUT with ``body`` (page text included)."""
    captured: List[str] = []

    class Handler(BaseHTTPRequestHandler):
        def _answer(self):
            length = int(self.headers.get("Content-Length", "0"))
            self.rfile.read(length)
            captured.append(f"{self.command} {self.path}")
            encoded = json.dumps(body).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

        do_GET = do_POST = do_PUT = _answer

        def log_message(self, *_args):
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", captured
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


ALL_ACTIONS = [
    {"action": "kb_spaces"},
    {"action": "kb_tree", "space": "ALY"},
    {"action": "kb_search", "query": PAGE_SECRET},
    {"action": "kb_read", "page": f"{BASE}/kb/ALY/{SLUG_SECRET}-{SHORT_A}"},
    {"action": "kb_read", "page": SHORT_A, "path": [TITLE_SECRET]},
    {"action": "kb_create", "space": "ALY", "title": TITLE_SECRET},
    {
        "action": "kb_update",
        "page": SHORT_A,
        "content_md": WRITE_SECRET,
        "base_revision": 1,
        "base_content_sha256": "a" * 64,
    },
    {
        "action": "kb_section",
        "page": SHORT_A,
        "path": [TITLE_SECRET],
        "mode": "append",
        "text": WRITE_SECRET,
        "base_revision": 1,
    },
    {"action": "kb_move", "page": SHORT_A, "parent": None},
    {"action": "kb_backlinks", "page": SHORT_A},
    {"action": "kb_backlinks", "spec": "ALY-45"},
    {"action": "kb_history", "page": SHORT_A},
    {"action": "kb_history", "page": SHORT_A, "version": 2},
    {"action": "kb_restore", "page": SHORT_A, "version": 2},
]


async def test_no_action_logs_page_content_queries_or_tokens(caplog, restore_logging):
    """BR-05 across every action: answers carry page text and a signed URL."""
    configure_logging(level="DEBUG")
    logging.getLogger().addHandler(caplog.handler)
    caplog.set_level(logging.DEBUG)
    body = page_body()
    body["data"]["items"] = [dict(body["data"])]
    body["data"]["nodes"] = [dict(body["data"])]
    body["data"]["headings"] = [{"path": [TITLE_SECRET], "level": 1, "index": 0}]
    body["data"]["text"] = body["data"]["content_md"]
    with _kb_server(body) as (base_url, captured):
        tool = make_tool(base_url, logging.getLogger("test.kb"))
        with request_scope(principal("grant-a")):
            for arguments in ALL_ACTIONS:
                result = await tool.execute(arguments, tool._context)
                assert not result.get("isError"), (arguments, result)
    methods = {line.split(" ", 1)[0] for line in captured}
    assert methods == {"GET", "POST", "PUT"}
    logged = caplog.text + "".join(
        json.dumps(record.__dict__, default=str) for record in caplog.records
    )
    for secret in (
        PAGE_SECRET,
        TITLE_SECRET,
        WRITE_SECRET,
        "SIGNED-URL-MUST-NOT-BE-LOGGED",
        SLUG_SECRET,
        SERVICE_TOKEN,
        "Bearer ",
    ):
        assert secret not in logged, secret


async def test_server_tool_error_log_carries_no_input_content(caplog, restore_logging):
    """The tools/call error path of the server logs no content."""
    from allye_mcp.application.prompt_registry import PromptRegistry
    from allye_mcp.application.tool_registry import ToolRegistry
    from allye_mcp.interface.mcp_server import SimpleMcpServer

    configure_logging(level="DEBUG")
    logging.getLogger().addHandler(caplog.handler)
    caplog.set_level(logging.DEBUG)
    with _kb_server(page_body()) as (base_url, captured):
        tool = make_tool(base_url, logging.getLogger("test.kb"))
        server = SimpleMcpServer(
            context=tool._context,
            registry=ToolRegistry([tool]),
            prompt_registry=PromptRegistry([]),
        )
        calls = [
            # invalid mission_ref next to content: a validation error
            {
                "action": "kb_create",
                "space": "ALY",
                "title": TITLE_SECRET,
                "content_md": WRITE_SECRET,
                "mission_ref": "bad ref",
            },
            # content above the write cap
            {
                "action": "kb_create",
                "space": "ALY",
                "title": TITLE_SECRET,
                "content_md": WRITE_SECRET * 5_000,
            },
            # a foreign page URL
            {
                "action": "kb_read",
                "page": f"https://evil.example/kb/ALY/{SLUG_SECRET}-{SHORT_A}",
            },
        ]
        with request_scope(principal("grant-a")):
            for n, arguments in enumerate(calls):
                response = await server.handle(
                    {
                        "method": "tools/call",
                        "id": n,
                        "params": {"name": "kb", "arguments": arguments},
                    }
                )
                assert response["result"]["isError"] is True
                text = response["result"]["content"][0]["text"]
                assert WRITE_SECRET not in text and SLUG_SECRET not in text
    assert captured == []  # refused locally
    logged = caplog.text + "".join(
        json.dumps(record.__dict__, default=str) for record in caplog.records
    )
    assert any("raised" in record.getMessage() for record in caplog.records)
    for secret in (TITLE_SECRET, WRITE_SECRET, SLUG_SECRET, "evil.example"):
        assert secret not in logged, secret
