# SPDX-License-Identifier: Elastic-2.0
"""Behavioral tests for the internal OAuth client-credentials client."""

from __future__ import annotations

import base64
import json
import logging
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote

import pytest

from allye_mcp.infrastructure import observability
from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.infrastructure.auth.oauth_client_credentials import (
    OAuthClientCredentials,
)


@contextmanager
def token_server(responses):
    captured = []
    response_lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length).decode()
            with response_lock:
                captured.append(
                    {
                        "path": self.path,
                        "authorization": self.headers.get("Authorization"),
                        "content_type": self.headers.get("Content-Type"),
                        "request_id": self.headers.get("X-Request-Id"),
                        "form": parse_qs(body),
                    }
                )
                status, payload = responses[min(len(captured) - 1, len(responses) - 1)]
            encoded = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

        def log_message(self, *_args):
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/oauth/v2/token", captured
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


def make_credentials(token_url: str) -> OAuthClientCredentials:
    return OAuthClientCredentials(
        token_url=token_url,
        client_id="allye-mcp-internal",
        client_secret="service-secret",
        resource="https://api.allye.app/internal/mcp",
    )


def decode_provider_basic(header: str) -> tuple[str, str]:
    encoded = header.removeprefix("Basic ")
    username, password = base64.b64decode(encoded).decode().split(":", 1)

    def decode(value: str) -> str:
        return unquote(value.replace("+", "%20"))

    return decode(username), decode(password)


def test_posts_form_basic_scope_and_internal_resource_then_caches():
    with token_server(
        [(200, {"access_token": "service-token", "expires_in": 3600})]
    ) as (token_url, captured):
        credentials = make_credentials(token_url)
        assert credentials.get_token() == "service-token"
        assert credentials.get_token() == "service-token"

    assert len(captured) == 1
    assert captured[0].pop("request_id").startswith("mcp-request-")
    expected_basic = base64.b64encode(b"allye-mcp-internal:service-secret").decode()
    assert captured[0] == {
        "path": "/oauth/v2/token",
        "authorization": f"Basic {expected_basic}",
        "content_type": "application/x-www-form-urlencoded",
        "form": {
            "grant_type": ["client_credentials"],
            "scope": ["mcp:delegate"],
            "resource": ["https://api.allye.app/internal/mcp"],
        },
    }


def test_basic_components_round_trip_provider_form_decoding():
    with token_server(
        [(200, {"access_token": "service-token", "expires_in": 3600})]
    ) as (token_url, captured):
        credentials = OAuthClientCredentials(
            token_url=token_url,
            client_id="client+/% id",
            client_secret="secret+/%: value",
            resource="https://api.allye.app/internal/mcp",
        )
        assert credentials.get_token() == "service-token"

    assert decode_provider_basic(captured[0]["authorization"]) == (
        "client+/% id",
        "secret+/%: value",
    )
    assert "client_secret" not in captured[0]["form"]


def test_invalidation_fetches_a_new_service_token():
    with token_server(
        [
            (200, {"access_token": "first", "expires_in": 3600}),
            (200, {"access_token": "second", "expires_in": 3600}),
        ]
    ) as (token_url, captured):
        credentials = make_credentials(token_url)
        assert credentials.get_token() == "first"
        credentials.invalidate()
        assert credentials.get_token() == "second"

    assert len(captured) == 2


def test_refreshes_when_less_than_thirty_seconds_remain():
    with token_server(
        [
            (200, {"access_token": "short", "expires_in": 29}),
            (200, {"access_token": "renewed", "expires_in": 3600}),
        ]
    ) as (token_url, captured):
        credentials = make_credentials(token_url)
        assert credentials.get_token() == "short"
        assert credentials.get_token() == "renewed"

    assert len(captured) == 2


def test_concurrent_callers_share_one_refresh():
    with token_server([(200, {"access_token": "shared", "expires_in": 3600})]) as (
        token_url,
        captured,
    ):
        credentials = make_credentials(token_url)
        with ThreadPoolExecutor(max_workers=8) as pool:
            tokens = list(pool.map(lambda _index: credentials.get_token(), range(16)))

    assert tokens == ["shared"] * 16
    assert len(captured) == 1


@pytest.mark.parametrize(
    "payload",
    [
        {},
        {"access_token": "", "expires_in": 3600},
        {"access_token": "token", "expires_in": 0},
        {"access_token": "token", "expires_in": True},
    ],
)
def test_rejects_invalid_token_responses_without_retry(payload):
    with token_server([(200, payload)]) as (token_url, captured):
        with pytest.raises(McpHttpError) as raised:
            make_credentials(token_url).get_token()

    assert raised.value.status_code == 503
    assert raised.value.code == "MCP_AUTH_UNAVAILABLE"
    assert len(captured) == 1


def test_token_endpoint_failure_is_not_retried():
    with token_server([(503, {"error": "temporarily_unavailable"})]) as (
        token_url,
        captured,
    ):
        with pytest.raises(McpHttpError) as raised:
            make_credentials(token_url).get_token()

    assert raised.value.status_code == 503
    assert len(captured) == 1


def test_mcp_http_error_preserves_boundary_fields_and_rejects_other_statuses():
    error = McpHttpError(
        403,
        "MCP_INSUFFICIENT_SCOPE",
        "Scope required",
        required_scope="mcp:tools",
    )
    assert error.status_code == 403
    assert error.code == "MCP_INSUFFICIENT_SCOPE"
    assert error.message == "Scope required"
    assert error.required_scope == "mcp:tools"
    with pytest.raises(ValueError, match="401, 403, or 503"):
        McpHttpError(422, "BUSINESS_ERROR", "Not an auth boundary")


# ALY-25.2: token endpoint 503s are logged and counted once (AC-02, AC-08, NFR-01)


class _Records(logging.Handler):
    def __init__(self):
        super().__init__(level=logging.DEBUG)
        self.records = []

    def emit(self, record):
        self.records.append(record)


@pytest.fixture
def records():
    handler = _Records()
    logger = logging.getLogger("allye_mcp")
    previous = logger.level
    logger.setLevel(logging.DEBUG)
    logger.addHandler(handler)
    observability.reset_503_counts()
    try:
        yield handler.records
    finally:
        logger.removeHandler(handler)
        logger.setLevel(previous)
        observability.reset_503_counts()


def _assert_no_secrets(records):
    flat = " ".join(r.getMessage() + repr(r.__dict__) for r in records)
    for secret in ("service-secret", "Basic ", "leaked-token"):
        assert secret not in flat


def test_refused_token_request_logs_request_id_and_status(records):
    with token_server([(503, {"error": "temporarily_unavailable"})]) as (
        token_url,
        captured,
    ):
        with pytest.raises(McpHttpError) as raised:
            make_credentials(token_url).get_token()

    assert raised.value.code == "MCP_AUTH_UNAVAILABLE"
    [error] = [r for r in records if r.levelno == logging.ERROR]
    assert error.site == "token_endpoint"
    assert error.cause == "token_endpoint_refused"
    assert error.request_id == captured[0]["request_id"]
    assert error.request_id.startswith("mcp-request-")
    assert error.status == 503
    assert error.method == "POST"
    assert error.endpoint == "/oauth/v2/token"
    assert error.elapsed_ms is not None
    _assert_no_secrets(records)
    assert observability.allye_503_counts() == {
        ("allye-mcp", "token_endpoint", "token_endpoint_refused"): 1
    }


@pytest.mark.parametrize(
    "payload",
    [
        [1, 2],
        {},
        {"access_token": "", "expires_in": 3600},
        {"access_token": "leaked-token", "expires_in": 0},
    ],
)
def test_invalid_token_response_is_recorded_as_invalid(records, payload):
    with token_server([(200, payload)]) as (token_url, captured):
        with pytest.raises(McpHttpError):
            make_credentials(token_url).get_token()

    [error] = [r for r in records if r.levelno == logging.ERROR]
    assert error.cause == "token_endpoint_invalid"
    assert error.request_id == captured[0]["request_id"]
    _assert_no_secrets(records)
    assert observability.allye_503_counts() == {
        ("allye-mcp", "token_endpoint", "token_endpoint_invalid"): 1
    }


def test_unreachable_token_endpoint_logs_exception_class(records, refused_url):
    with pytest.raises(McpHttpError):
        make_credentials(f"{refused_url}/oauth/v2/token").get_token()

    [error] = [r for r in records if r.levelno == logging.ERROR]
    assert error.cause == "token_endpoint_unreachable"
    assert error.error_class == "ConnectionError"
    assert error.endpoint == "/oauth/v2/token"
    _assert_no_secrets(records)
    assert observability.allye_503_counts() == {
        ("allye-mcp", "token_endpoint", "token_endpoint_unreachable"): 1
    }


def test_token_endpoint_error_carries_its_logged_request_id(records):
    with token_server([(503, {"error": "temporarily_unavailable"})]) as (
        token_url,
        captured,
    ):
        with pytest.raises(McpHttpError) as raised:
            make_credentials(token_url).get_token()

    [error] = [r for r in records if r.levelno == logging.ERROR]
    assert raised.value.request_id == error.request_id == captured[0]["request_id"]
    assert raised.value.cause == "token_endpoint_refused"
    assert raised.value.reached_api is False
