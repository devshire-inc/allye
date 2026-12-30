# SPDX-License-Identifier: Elastic-2.0
"""Loopback tests for outbound MCP-to-API authorization."""

from __future__ import annotations

import dataclasses
import json
import logging
from io import StringIO
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
import requests

from allye_mcp.infrastructure import observability
from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.infrastructure.http_client import HttpClient
from allye_mcp.infrastructure.request_context import McpPrincipal, request_scope


class StaticCredentials:
    def __init__(self):
        self.tokens = ["service-token"]
        self.invalidations = 0

    def get_token(self):
        return self.tokens[-1]

    def invalidate(self):
        self.invalidations += 1


@contextmanager
def capture_server(*, status=200, delay=0.0, payload=None):
    requests_seen = []
    request_seen = threading.Event()

    class Handler(BaseHTTPRequestHandler):
        def _handle(self):
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length)
            requests_seen.append(
                {
                    "method": self.command,
                    "path": self.path,
                    "headers": {
                        key.lower(): value for key, value in self.headers.items()
                    },
                    "body": body,
                }
            )
            request_seen.set()
            if delay:
                time.sleep(delay)
            body_out = json.dumps(
                {"data": payload if payload is not None else {"ok": True}}
            ).encode()
            try:
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body_out)))
                self.end_headers()
                self.wfile.write(body_out)
            except BrokenPipeError:
                pass

        do_GET = _handle
        do_POST = _handle
        do_PATCH = _handle
        do_PUT = _handle

        def log_message(self, *_args):
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield (
            f"http://127.0.0.1:{server.server_port}",
            requests_seen,
            request_seen,
        )
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


def principal() -> McpPrincipal:
    return McpPrincipal(
        issuer="https://api.allye.app/oauth/v2",
        user_id="user-a",
        tenant_id="tenant-a",
        client_id="public-client",
        resource="https://mcp.allye.app/mcp",
        grant_id="opaque-grant-a",
        scopes=("mcp:tools",),
        expires_at=2_000_000_000,
    )


def test_principal_request_uses_service_bearer_and_never_external_bearer():
    credentials = StaticCredentials()
    with capture_server() as (base_url, captured, _seen):
        client = HttpClient(
            base_url,
            default_headers={
                "Authorization": "Bearer stdio-pat",
                "X-Team-Id": "stdio-team",
            },
            service_credentials=credentials,
        )
        # Retargeted (ALY-16 BR-01): the team comes only from the caller.
        with request_scope(principal()):
            response = client.request(
                "POST",
                "/api/memories",
                json={"name": "one"},
                headers={"X-Team-Id": "team-a"},
            )

    assert response.status_code == 200
    assert len(captured) == 1
    headers = captured[0]["headers"]
    assert headers["authorization"] == "Bearer service-token"
    assert headers["x-allye-grant-id"] == "opaque-grant-a"
    assert headers["x-allye-mcp-resource"] == "https://mcp.allye.app/mcp"
    assert headers["x-team-id"] == "team-a"
    assert "external-mcp-jwt" not in repr(captured)
    assert "stdio-pat" not in repr(captured)


def test_service_only_grant_check_can_run_before_principal_exists():
    with capture_server() as (base_url, captured, _seen):
        client = HttpClient(base_url, service_credentials=StaticCredentials())
        client.request(
            "POST",
            "/api/internal/mcp/grants/check",
            service_grant_id="grant-before-principal",
            service_resource="https://mcp.allye.app/mcp",
        )

    headers = captured[0]["headers"]
    assert headers["authorization"] == "Bearer service-token"
    assert headers["x-allye-grant-id"] == "grant-before-principal"
    assert headers["x-allye-mcp-resource"] == "https://mcp.allye.app/mcp"


@pytest.mark.parametrize(
    "name",
    [
        "Authorization",
        "authorization",
        "X-Allye-Grant-Id",
        "x-allye-mcp-resource",
        "X-User-Id",
        "X-Tenant-Id",
    ],
)
def test_callers_cannot_override_delegation_headers(name):
    client = HttpClient(
        "https://api.example.com", service_credentials=StaticCredentials()
    )
    with pytest.raises(ValueError, match="owned by HttpClient"):
        client.request("GET", "/api/tasks", headers={name: "attacker"})


def test_scoped_service_headers_do_not_mutate_stdio_defaults():
    with capture_server() as (base_url, captured, _seen):
        client = HttpClient(
            base_url,
            default_headers={
                "Authorization": "Bearer stdio-pat",
                "X-Team-Id": "stdio-team",
            },
            service_credentials=StaticCredentials(),
        )
        with request_scope(principal()):
            client.request("GET", "/api/auth/profile")
        client.request("GET", "/api/auth/profile")

    first, second = captured
    assert first["headers"]["authorization"] == "Bearer service-token"
    assert first["headers"]["x-allye-grant-id"] == "opaque-grant-a"
    assert second["headers"]["authorization"] == "Bearer stdio-pat"
    assert "x-allye-grant-id" not in second["headers"]
    assert "x-allye-mcp-resource" not in second["headers"]
    assert "x-team-id" not in first["headers"]
    # Retargeted (ALY-16 BR-01): a default X-Team-Id is never forwarded.
    assert "x-team-id" not in second["headers"]


def test_team_header_comes_only_from_an_explicit_caller_header():
    with capture_server() as (base_url, captured, _seen):
        client = HttpClient(
            base_url,
            default_headers={"X-Team-Id": "default-team"},
            service_credentials=StaticCredentials(),
        )
        with request_scope(principal()):
            client.request("GET", "/api/memories")
            client.request(
                "POST", "/api/memories/save", json={}, headers={"X-Team-Id": "b"}
            )
            client.request("GET", "/api/memories")
        client.request("POST", "/api/todo-items", json={})

    teams = [request["headers"].get("x-team-id") for request in captured]
    assert teams == [None, "b", None, None]


def test_opt_out_strips_even_an_explicit_header():
    with capture_server() as (base_url, captured, _seen):
        HttpClient(base_url).request(
            "GET",
            "/api/specs/A-1",
            headers={"X-Team-Id": "team-x"},
            use_context_team=False,
        )

    assert "x-team-id" not in captured[0]["headers"]


def test_ac01_default_change_in_one_scope_never_reaches_another_scope():
    """AC-01: scope 1 changes the default team (PUT default-team); scope 2
    updates spec TEMA-12 on the same grant and sends no X-Team-Id."""
    import asyncio
    import logging as _logging

    from allye_mcp.application.tools.specs import SpecsTool
    from allye_mcp.infrastructure.allye_api.client import AllyeApiClient
    from allye_mcp.infrastructure.config import Settings
    from allye_mcp.infrastructure.context import AppContext

    team = {"id": "00000000-0000-4000-8000-000000000001", "name": "Development"}
    team["prefix"] = "TEMA"
    spec = {
        "id": "spec-1",
        "key": "TEMA-12",
        "title": "Spec",
        "status": "draft",
        "current_version": 2,
        "team": team,
    }
    with capture_server(payload=spec) as (base_url, captured, _seen):
        api = AllyeApiClient(
            base_url=base_url,
            personal_access_token=None,
            service_credentials=StaticCredentials(),
        )
        context = AppContext(
            settings=Settings(), logger=_logging.getLogger("test"), api_client=api
        )
        demo = "0c855121-0000-0000-0000-000000000003"
        # Retargeted (ALY-16.6): the removed session shims are replaced by
        # the real default-team write.
        with request_scope(principal()):
            api.set_default_team(demo)
        with request_scope(principal()):
            result = asyncio.run(
                SpecsTool(context).execute(
                    {"action": "spec_update", "spec": "TEMA-12", "title": "New"},
                    context,
                )
            )

    assert not result.get("isError")
    assert [request["method"] for request in captured] == ["PUT", "PATCH"]
    assert captured[0]["path"] == "/api/user-settings/default-team"
    assert captured[1]["path"] == "/api/specs/TEMA-12"
    assert "x-team-id" not in captured[1]["headers"]
    assert "TEMA-12" in result["content"][0]["text"]
    # The team line comes from the API response, not from scope 1's team.
    lines = result["content"][0]["text"].splitlines()
    assert [line for line in lines if line.startswith("Team:")] == [
        "Team: Development [TEMA] (00000000-0000-4000-8000-000000000001)"
    ]


def test_write_response_is_never_retried_on_server_failure():
    with capture_server(status=503) as (base_url, captured, _seen):
        response = HttpClient(base_url).request(
            "POST", "/api/memories/save", json={"content": "write"}
        )

    assert response.status_code == 503
    assert len(captured) == 1


def test_timed_out_write_is_never_replayed():
    with capture_server(delay=0.1) as (base_url, captured, request_seen):
        with pytest.raises(requests.Timeout):
            HttpClient(base_url, timeout=0.01).request(
                "POST", "/api/memories/save", json={"content": "write"}
            )
        assert request_seen.wait(1)
        time.sleep(0.15)

    assert len(captured) == 1


def test_structured_http_logs_preserve_correlation_without_request_secrets():
    class JsonRecordFormatter(logging.Formatter):
        def format(self, record):
            return json.dumps(record.__dict__, default=str)

    sink = StringIO()
    handler = logging.StreamHandler(sink)
    handler.setFormatter(JsonRecordFormatter())
    logger = logging.getLogger("allye_mcp.http")
    previous_level = logger.level
    logger.setLevel(logging.DEBUG)
    logger.addHandler(handler)
    try:
        with capture_server() as (base_url, captured, _seen):
            HttpClient(base_url).request(
                "GET",
                "/api/tasks?token=oauth-url-canary",
                params={"code": "oauth-query-canary"},
            )
        assert captured[0]["headers"]["x-request-id"] in sink.getvalue()
        assert "oauth-url-canary" not in sink.getvalue()
        assert "oauth-query-canary" not in sink.getvalue()
    finally:
        logger.removeHandler(handler)
        logger.setLevel(previous_level)


# ALY-25.2: request id ownership and 503 observability (AC-02, AC-05, AC-08)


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


def test_caller_supplied_request_id_is_kept_and_absent_one_is_generated():
    with capture_server() as (base_url, captured, _seen):
        client = HttpClient(base_url)
        client.request("GET", "/api/a", headers={"X-Request-Id": "mcp-request-given"})
        client.request("GET", "/api/b")

    assert captured[0]["headers"]["x-request-id"] == "mcp-request-given"
    assert captured[1]["headers"]["x-request-id"].startswith("mcp-request-")
    assert captured[1]["headers"]["x-request-id"] != "mcp-request-given"


def test_response_is_logged_at_info_with_request_id_path_status_and_elapsed(records):
    with capture_server(status=201) as (base_url, _captured, _seen):
        HttpClient(base_url).request(
            "POST",
            "/api/memories/save?token=path-canary",
            json={"content": "body-canary"},
            headers={"X-Request-Id": "mcp-request-rid"},
        )

    [info] = [
        r for r in records if r.levelno == logging.INFO and r.name == "allye_mcp.http"
    ]
    message = info.getMessage()
    for expected in (
        "request_id=mcp-request-rid",
        "method=POST",
        "endpoint=/api/memories/save",
        "status=201",
        "elapsed_ms=",
    ):
        assert expected in message
    assert info.request_id == "mcp-request-rid"
    assert info.endpoint == "/api/memories/save"
    assert info.elapsed_ms >= 0
    flat = " ".join(r.getMessage() + repr(r.__dict__) for r in records)
    assert "path-canary" not in flat
    assert "body-canary" not in flat


def test_missing_service_credentials_is_recorded_before_sending(records):
    with capture_server() as (base_url, captured, _seen):
        with request_scope(principal()):
            with pytest.raises(McpHttpError) as raised:
                HttpClient(base_url).request(
                    "GET", "/api/tasks", headers={"X-Request-Id": "mcp-request-cm"}
                )

    assert raised.value.status_code == 503
    assert raised.value.code == "MCP_AUTH_UNAVAILABLE"
    assert captured == []
    [error] = [r for r in records if r.levelno == logging.ERROR]
    assert error.site == "http_client"
    assert error.cause == "credentials_missing"
    assert error.request_id == "mcp-request-cm"
    assert error.endpoint == "/api/tasks"
    assert observability.allye_503_counts() == {
        ("allye-mcp", "http_client", "credentials_missing"): 1
    }


def test_incomplete_principal_is_recorded_before_sending(records):
    incomplete = dataclasses.replace(principal(), grant_id=None)
    with capture_server() as (base_url, captured, _seen):
        with request_scope(incomplete):
            with pytest.raises(McpHttpError) as raised:
                HttpClient(base_url, service_credentials=StaticCredentials()).request(
                    "GET", "/api/tasks"
                )

    assert raised.value.code == "MCP_AUTH_UNAVAILABLE"
    assert captured == []
    [error] = [r for r in records if r.levelno == logging.ERROR]
    assert error.cause == "principal_incomplete"
    assert error.request_id.startswith("mcp-request-")
    assert raised.value.request_id == error.request_id
    assert raised.value.reached_api is False
    assert raised.value.cause == "principal_incomplete"
    assert observability.allye_503_counts() == {
        ("allye-mcp", "http_client", "principal_incomplete"): 1
    }


def test_token_endpoint_errors_are_not_recorded_again_here(records):
    class FailingCredentials(StaticCredentials):
        def get_token(self):
            raise McpHttpError(503, "MCP_AUTH_UNAVAILABLE", "token endpoint down")

    with capture_server() as (base_url, captured, _seen):
        with request_scope(principal()):
            with pytest.raises(McpHttpError):
                HttpClient(base_url, service_credentials=FailingCredentials()).request(
                    "GET", "/api/tasks"
                )

    assert captured == []
    assert [r for r in records if r.levelno == logging.ERROR] == []
    assert observability.allye_503_counts() == {}
