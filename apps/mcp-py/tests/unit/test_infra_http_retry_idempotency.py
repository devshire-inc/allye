# SPDX-License-Identifier: Elastic-2.0
"""Real HTTP proof that transport failures never cause implicit replay.

Only a response explicitly carrying ``MCP_SERVICE_UNAUTHORIZED`` may be
re-issued by the API facade. ``HttpClient`` itself always performs one network
request, including for methods HTTP otherwise calls idempotent.
"""

from __future__ import annotations

import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import List

import pytest

from allye_mcp.infrastructure.http_client import HttpClient


class _SlowWriteServer:
    """Records every request it receives, then stalls past the client timeout.

    Models the real /api/memories/save: the write is committed server-side
    before the (slow) response is produced.
    """

    def __init__(self, stall_seconds: float = 1.5) -> None:
        self.received: List[str] = []
        received = self.received
        stall = stall_seconds

        class Handler(BaseHTTPRequestHandler):
            def _record_and_stall(self) -> None:
                length = int(self.headers.get("Content-Length", 0))
                self.rfile.read(length)
                received.append(self.command)
                time.sleep(stall)
                try:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"action":"created"}')
                except BrokenPipeError:  # client already gave up
                    pass

            do_POST = _record_and_stall
            do_PATCH = _record_and_stall
            do_GET = _record_and_stall

            def log_message(self, *args: object) -> None:
                pass

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self._server.server_address[1]

    def __enter__(self) -> "_SlowWriteServer":
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self._server.shutdown()
        self._server.server_close()


def _timed_out_call(client: HttpClient, method: str) -> None:
    """Issue a request that is guaranteed to time out client-side."""
    with pytest.raises(Exception):
        client.request(method, "/api/memories/save", json={"title": "dup"})


class TestNonIdempotentMethodsAreNotRetried:
    """POST/PATCH must reach the server exactly once, even on timeout."""

    def test_timed_out_post_reaches_server_once(self):
        with _SlowWriteServer() as server:
            client = HttpClient(base_url=f"http://127.0.0.1:{server.port}", timeout=0.3)

            _timed_out_call(client, "POST")

            # Give any (unwanted) retry attempt time to land before asserting.
            time.sleep(2.5)
            assert server.received == ["POST"], (
                "a timed-out memory_save POST was replayed — each replay is a "
                "duplicate memory (TEMA-2138)"
            )

    def test_timed_out_patch_reaches_server_once(self):
        with _SlowWriteServer() as server:
            client = HttpClient(base_url=f"http://127.0.0.1:{server.port}", timeout=0.3)

            _timed_out_call(client, "PATCH")

            time.sleep(2.5)
            assert server.received == ["PATCH"]


class TestNoImplicitRetryPolicy:
    """Reads are not replayed either; authorization is checked per operation."""

    def test_timed_out_get_reaches_server_once(self):
        with _SlowWriteServer() as server:
            client = HttpClient(base_url=f"http://127.0.0.1:{server.port}", timeout=0.3)

            _timed_out_call(client, "GET")

            time.sleep(2.5)
            assert server.received == ["GET"]
