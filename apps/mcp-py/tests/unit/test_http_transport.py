# SPDX-License-Identifier: Elastic-2.0
"""Loopback behavioral tests for the MCP OAuth HTTP boundary."""

from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import jwt
import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from jwt.algorithms import RSAAlgorithm

from allye_mcp.infrastructure import observability
from allye_mcp.infrastructure.allye_api.client import AllyeApiClient
from allye_mcp.infrastructure.auth.jwks_client import JWKSClient
from allye_mcp.infrastructure.auth.jwt_validator import JWTValidator
from allye_mcp.infrastructure.config import Settings
from allye_mcp.infrastructure.context import AppContext
from allye_mcp.infrastructure.request_context import get_request_principal
from allye_mcp.interface.mcp_server import build_server
from allye_mcp.interface.transports import HttpTransport

ISSUER = "https://api.allye.app/oauth/v2"
RESOURCE = "https://mcp.allye.app/mcp"
ORIGIN = "http://127.0.0.1:3000"


class StaticCredentials:
    def get_token(self):
        return "internal-service-token"

    def invalidate(self):
        return None


class RecordingServer:
    def __init__(self, api_client):
        self.context = SimpleNamespace(api_client=api_client)
        self.calls = []

    async def handle(self, payload):
        principal = get_request_principal()
        # Retargeted (ALY-16 BR-01): there is no request team to record.
        self.calls.append(
            (payload.get("method"), principal.grant_id if principal else None)
        )
        if (payload.get("params") or {}).get("name") == "scope-probe":
            return {
                "jsonrpc": "2.0",
                "id": payload.get("id"),
                "result": {"scopes": list(principal.scopes)},
            }
        if (
            payload.get("method") == "tools/call"
            and (payload.get("params") or {}).get("name") == "downstream-boundary"
        ):
            await asyncio.to_thread(self.context.api_client.get_profile)
        if payload.get("method") == "notifications/initialized":
            return None
        if payload.get("method") == "initialize":
            return {
                "jsonrpc": "2.0",
                "id": payload.get("id"),
                "result": {"protocolVersion": "2025-06-18"},
            }
        return {"jsonrpc": "2.0", "id": payload.get("id"), "result": {}}


@pytest.fixture
async def surface():
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public_jwk = RSAAlgorithm.to_jwk(private_key.public_key(), as_dict=True)
    public_jwk.update({"kid": "key-1", "alg": "RS256", "use": "sig"})
    state = {
        "jwks_status": 200,
        "jwks_hits": 0,
        "jwks": [public_jwk],
        "grant_status": 200,
        "grant_code": None,
        "grant_overrides": {},
        "checks": [],
        "downstream_status": 200,
        "downstream_code": None,
    }

    async def jwks(_request):
        state["jwks_hits"] += 1
        if state["jwks_status"] != 200:
            return web.Response(status=state["jwks_status"])
        return web.json_response({"keys": state["jwks"]})

    async def check_grant(request):
        body = await request.json()
        state["checks"].append(
            {
                "body": body,
                "authorization": request.headers.get("Authorization"),
                "grant": request.headers.get("X-Allye-Grant-Id"),
                "resource": request.headers.get("X-Allye-Mcp-Resource"),
            }
        )
        if state["grant_status"] != 200:
            code = state["grant_code"] or "MCP_AUTH_UNAVAILABLE"
            return web.json_response(
                {
                    "error": {
                        "statusCode": state["grant_status"],
                        "message": {"code": code, "message": "controlled"},
                    }
                },
                status=state["grant_status"],
            )
        grant = {
            "grant_id": "grant-1",
            "user_id": "user-1",
            "tenant_id": "tenant-1",
            "client_id": "client-1",
            "resource": RESOURCE,
            "scopes": ["mcp:tools"],
            "expires_at": (datetime.now(timezone.utc) + timedelta(days=30)).isoformat(),
        }
        grant.update(state["grant_overrides"])
        return web.json_response({"data": grant})

    async def profile(_request):
        status = state["downstream_status"]
        if status == 200:
            return web.json_response({"data": {"user": {"id": "user-1"}}})
        code = state["downstream_code"] or "MCP_AUTH_UNAVAILABLE"
        return web.json_response(
            {
                "error": {
                    "statusCode": status,
                    "message": {"code": code, "message": "controlled"},
                }
            },
            status=status,
        )

    dependency_app = web.Application()
    dependency_app.add_routes(
        [
            web.get("/oauth/v2/jwks", jwks),
            web.post("/api/internal/mcp/grants/check", check_grant),
            web.get("/api/auth/profile", profile),
            web.post("/api/kb/pages", profile),
        ]
    )
    dependency_server = TestServer(dependency_app)
    await dependency_server.start_server()
    base_url = str(dependency_server.make_url("/")).rstrip("/")

    api_client = AllyeApiClient(
        base_url,
        None,
        service_credentials=StaticCredentials(),
    )
    validator = JWTValidator(
        JWKSClient(f"{base_url}/oauth/v2/jwks"),
        issuer=ISSUER,
        resource=RESOURCE,
    )
    recording_server = RecordingServer(api_client)
    transport = HttpTransport(
        recording_server,
        host="127.0.0.1",
        port=0,
        auth_server_url=ISSUER,
        mcp_resource=RESOURCE,
        allowed_origins=[ORIGIN],
        jwt_validator=validator,
        api_client=api_client,
    )
    mcp_app = web.Application(middlewares=[transport._safe_access_log])
    mcp_app.add_routes(
        [
            web.get("/health", transport._handle_health),
            web.get(
                "/.well-known/oauth-protected-resource/mcp",
                transport._handle_protected_resource_metadata,
            ),
            web.get("/mcp", transport._handle_mcp_get),
            web.post("/mcp", transport._handle_mcp),
            web.options("/mcp", transport._handle_options),
        ]
    )
    client = TestClient(TestServer(mcp_app, access_log=None))
    await client.start_server()

    def access_token(**overrides):
        now = int(time.time())
        claims = {
            "iss": ISSUER,
            "sub": "user-1",
            "aud": RESOURCE,
            "client_id": "client-1",
            "tenant_id": "tenant-1",
            "grant_id": "grant-1",
            "scope": "mcp:tools",
            "exp": now + 3600,
            "iat": now,
            "jti": "access-1",
        }
        claims.update(overrides)
        return jwt.encode(
            claims,
            private_key,
            algorithm="RS256",
            headers={"kid": "key-1", "typ": "at+jwt"},
        )

    yield SimpleNamespace(
        client=client,
        server=recording_server,
        state=state,
        token=access_token,
        private_key=private_key,
        public_jwk=public_jwk,
        transport=transport,
    )
    await client.close()
    await dependency_server.close()


def bearer(surface, **claims):
    return {"Authorization": f"Bearer {surface.token(**claims)}"}


@pytest.mark.parametrize(
    "payload",
    [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        {"jsonrpc": "2.0", "id": 3, "method": "ping"},
        {
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {"name": "team", "arguments": {"action": "team_current"}},
        },
    ],
)
async def test_every_operation_checks_activity_before_dispatch(surface, payload):
    response = await surface.client.post("/mcp", json=payload, headers=bearer(surface))

    assert response.status in (200, 202)
    assert len(surface.state["checks"]) == 1
    check = surface.state["checks"][0]
    assert check["authorization"] == "Bearer internal-service-token"
    assert check["grant"] == "grant-1"
    assert check["resource"] == RESOURCE
    assert surface.server.calls == [(payload["method"], "grant-1")]


@pytest.mark.parametrize(
    ("status", "code", "expected_status"),
    [
        (401, "MCP_GRANT_INVALID", 401),
        (403, "MCP_FORBIDDEN", 403),
        (503, "MCP_AUTH_UNAVAILABLE", 503),
    ],
)
async def test_activity_failure_is_http_error_and_never_dispatches(
    surface, status, code, expected_status
):
    surface.state["grant_status"] = status
    surface.state["grant_code"] = code
    response = await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
        headers=bearer(surface),
    )

    assert response.status == expected_status
    assert (await response.json())["error"]["message"]["code"] == code
    assert surface.server.calls == []


async def test_missing_and_invalid_bearers_have_exact_challenges(surface):
    missing = await surface.client.post(
        "/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "ping"}
    )
    assert missing.status == 401
    assert missing.headers["WWW-Authenticate"] == (
        'Bearer resource_metadata="https://mcp.allye.app/'
        '.well-known/oauth-protected-resource/mcp"'
    )

    expired = await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 2, "method": "ping"},
        headers=bearer(surface, exp=int(time.time()) - 1, iat=int(time.time()) - 10),
    )
    assert expired.status == 401
    assert expired.headers["WWW-Authenticate"].endswith('error="invalid_token"')
    assert surface.state["checks"] == []
    assert surface.server.calls == []


def _forged(headers, key, **claims):
    now = int(time.time())
    payload = {
        "iss": ISSUER,
        "sub": "user-1",
        "aud": RESOURCE,
        "client_id": "client-1",
        "tenant_id": "tenant-1",
        "grant_id": "grant-1",
        "scope": "mcp:tools",
        "exp": now + 3600,
        "iat": now,
        "jti": "forged",
    }
    payload.update(claims)
    algorithm = headers.pop("alg")
    return jwt.encode(payload, key, algorithm=algorithm, headers=headers)


async def _post_ping(surface, token):
    return await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": "ping"},
        headers={"Authorization": f"Bearer {token}"},
    )


def _assert_rejected_at_edge(response, surface):
    assert response.status == 401
    assert response.headers["WWW-Authenticate"].endswith('error="invalid_token"')
    assert surface.state["checks"] == []
    assert surface.server.calls == []


@pytest.mark.parametrize(
    ("alg", "key"),
    [
        ("HS256", "oauth-test-symmetric-secret-at-least-32-bytes"),
        ("ES256", ec.generate_private_key(ec.SECP256R1())),
    ],
)
async def test_ac07_non_rs256_token_is_401_and_causes_no_jwks_fetch(surface, alg, key):
    token = _forged({"alg": alg, "kid": "key-1", "typ": "at+jwt"}, key)
    response = await _post_ping(surface, token)
    _assert_rejected_at_edge(response, surface)
    assert surface.state["jwks_hits"] == 0


async def test_ac07_alg_none_token_is_401_and_causes_no_jwks_fetch(surface):
    now = int(time.time())
    token = jwt.encode(
        {"iss": ISSUER, "aud": RESOURCE, "sub": "user-1", "exp": now + 3600},
        None,
        algorithm="none",
        headers={"kid": "key-1", "typ": "at+jwt"},
    )
    response = await _post_ping(surface, token)
    _assert_rejected_at_edge(response, surface)
    assert surface.state["jwks_hits"] == 0


async def test_ac07_token_without_aud_is_401(surface):
    now = int(time.time())
    token = jwt.encode(
        {
            "iss": ISSUER,
            "sub": "user-1",
            "client_id": "client-1",
            "tenant_id": "tenant-1",
            "grant_id": "grant-1",
            "scope": "mcp:tools",
            "exp": now + 3600,
            "iat": now,
            "jti": "no-aud",
        },
        surface.private_key,
        algorithm="RS256",
        headers={"kid": "key-1", "typ": "at+jwt"},
    )
    _assert_rejected_at_edge(await _post_ping(surface, token), surface)


async def test_ac07_unknown_kid_after_successful_jwks_is_401(surface):
    token = _forged(
        {"alg": "RS256", "kid": "no-such-key", "typ": "at+jwt"},
        surface.private_key,
    )
    _assert_rejected_at_edge(await _post_ping(surface, token), surface)


@pytest.mark.parametrize(
    "claims",
    [
        {"aud": "https://other-resource.example/mcp"},
        {"iss": "https://other-issuer.example/oauth/v2"},
    ],
)
async def test_ac04_token_for_other_resource_or_issuer_is_401(surface, claims):
    _assert_rejected_at_edge(
        await _post_ping(surface, surface.token(**claims)), surface
    )


async def test_ac04_token_signed_by_unpublished_key_reusing_kid_is_401(surface):
    foreign = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    token = _forged({"alg": "RS256", "kid": "key-1", "typ": "at+jwt"}, foreign)
    _assert_rejected_at_edge(await _post_ping(surface, token), surface)


async def test_scope_is_required_in_token_and_live_grant(surface):
    response = await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
        headers=bearer(surface, scope="openid"),
    )
    assert response.status == 403
    assert response.headers["WWW-Authenticate"] == (
        'Bearer error="insufficient_scope", scope="mcp:tools"'
    )
    assert len(surface.state["checks"]) == 1
    assert surface.server.calls == []
    surface.state["grant_overrides"] = {"scopes": []}
    no_live_scope = await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        headers=bearer(surface),
    )
    assert no_live_scope.status == 403
    assert surface.server.calls == []


async def test_scope_reconciliation_uses_intersection_without_expanding_authority(
    surface,
):
    reduced = await surface.client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": "scope-probe"},
        },
        headers=bearer(surface, scope="mcp:tools profile"),
    )
    assert reduced.status == 200
    assert (await reduced.json())["result"]["scopes"] == ["mcp:tools"]
    surface.state["grant_overrides"] = {"scopes": ["mcp:tools", "profile"]}
    narrower_token = await surface.client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {"name": "scope-probe"},
        },
        headers=bearer(surface),
    )
    assert narrower_token.status == 200
    assert (await narrower_token.json())["result"]["scopes"] == ["mcp:tools"]


async def test_binding_mismatch_is_invalid_token(surface):
    surface.state["grant_overrides"] = {"tenant_id": "tenant-attacker"}
    response = await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": "ping"},
        headers=bearer(surface),
    )
    assert response.status == 401
    assert surface.server.calls == []


async def test_known_cached_key_survives_jwks_outage_but_unknown_kid_is_503(surface):
    first = await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": "ping"},
        headers=bearer(surface),
    )
    assert first.status == 200
    surface.state["jwks_status"] = 503

    cached = await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 2, "method": "ping"},
        headers=bearer(surface),
    )
    assert cached.status == 200

    rotated_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    now = int(time.time())
    rotated = jwt.encode(
        {
            "iss": ISSUER,
            "sub": "user-1",
            "aud": RESOURCE,
            "client_id": "client-1",
            "tenant_id": "tenant-1",
            "grant_id": "grant-1",
            "scope": "mcp:tools",
            "exp": now + 3600,
            "iat": now,
            "jti": "access-2",
        },
        rotated_key,
        algorithm="RS256",
        headers={"kid": "key-2", "typ": "at+jwt"},
    )
    unavailable = await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 3, "method": "ping"},
        headers={"Authorization": f"Bearer {rotated}"},
    )
    assert unavailable.status == 503


async def test_successful_refresh_without_unknown_kid_is_401(surface):
    await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": "ping"},
        headers=bearer(surface),
    )
    other_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    now = int(time.time())
    unknown = jwt.encode(
        {
            "iss": ISSUER,
            "sub": "user-1",
            "aud": RESOURCE,
            "client_id": "client-1",
            "tenant_id": "tenant-1",
            "grant_id": "grant-1",
            "scope": "mcp:tools",
            "exp": now + 3600,
            "iat": now,
            "jti": "unknown",
        },
        other_key,
        algorithm="RS256",
        headers={"kid": "unknown", "typ": "at+jwt"},
    )
    response = await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 2, "method": "ping"},
        headers={"Authorization": f"Bearer {unknown}"},
    )
    assert response.status == 401


@pytest.mark.parametrize(
    ("status", "code"),
    [
        (401, "MCP_GRANT_INVALID"),
        (403, "MCP_FORBIDDEN"),
        (503, "MCP_AUTH_UNAVAILABLE"),
    ],
)
async def test_downstream_boundary_error_mid_tool_call_is_http_not_jsonrpc(
    surface, status, code
):
    surface.state["downstream_status"] = status
    surface.state["downstream_code"] = code
    response = await surface.client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": {"name": "downstream-boundary", "arguments": {}},
        },
        headers=bearer(surface),
    )

    assert response.status == status
    body = await response.json()
    assert body["error"]["message"]["code"] == code
    assert "jsonrpc" not in body
    assert len(surface.state["checks"]) == 1


async def test_plan_refusal_is_a_200_tool_error_and_the_connection_stays_valid(
    surface,
):
    context = AppContext(
        settings=Settings(),
        logger=logging.getLogger("test"),
        api_client=surface.server.context.api_client,
    )
    surface.transport._server = build_server(context)
    surface.state["downstream_status"] = 403
    surface.state["downstream_code"] = "PLAN_LIMIT_REACHED"

    response = await surface.client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": {
                "name": "kb",
                "arguments": {"action": "kb_create", "space": "ALY", "title": "t"},
            },
        },
        headers=bearer(surface),
    )
    following = await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 9, "method": "ping"},
        headers=bearer(surface),
    )

    assert response.status == 200
    result = (await response.json())["result"]
    assert result["isError"] is True
    assert "Nothing was saved." in result["content"][0]["text"]
    assert following.status == 200


async def test_metadata_origin_protocol_and_framing_contract(surface):
    metadata = await surface.client.get(
        "/.well-known/oauth-protected-resource/mcp",
        headers={"Host": "attacker.invalid", "X-Forwarded-Host": "attacker.invalid"},
    )
    assert metadata.status == 200
    assert await metadata.json() == {
        "resource": RESOURCE,
        "authorization_servers": [ISSUER],
        "bearer_methods_supported": ["header"],
        "scopes_supported": ["mcp:tools"],
    }
    assert (
        await surface.client.get("/.well-known/oauth-protected-resource")
    ).status == 404
    assert (await surface.client.get("/mcp")).status == 405
    assert (await surface.client.post("/jsonrpc", json={})).status == 404
    assert (await surface.client.post("/mcp/tenant", json={})).status == 404

    denied_origin = await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": "ping"},
        headers={**bearer(surface), "Origin": "https://evil.invalid"},
    )
    assert denied_origin.status == 403
    assert surface.state["checks"] == []

    batch = await surface.client.post("/mcp", json=[], headers=bearer(surface))
    assert batch.status == 400
    unsupported = await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 2, "method": "ping"},
        headers={**bearer(surface), "MCP-Protocol-Version": "2024-11-05"},
    )
    assert unsupported.status == 400
    initialized = await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "method": "notifications/initialized"},
        headers={**bearer(surface), "MCP-Protocol-Version": "2025-06-18"},
    )
    assert initialized.status == 202


async def test_http_access_log_uses_route_template_and_omits_query_and_body_canaries(
    surface, caplog
):
    caplog.set_level("INFO", logger="allye_mcp.transport.http")
    response = await surface.client.post(
        "/mcp?token=query-token-canary&code=query-code-canary",
        json={
            "jsonrpc": "2.0",
            "id": 9,
            "method": "ping",
            "params": {
                "credentials": {
                    "access_token": "nested-access-canary",
                    "client_secret": "nested-secret-canary",
                }
            },
        },
        headers={
            **bearer(surface),
            "X-Request-Id": "request-123",
        },
    )
    assert response.status == 200

    records = [
        record for record in caplog.records if record.name == "allye_mcp.transport.http"
    ]
    assert records
    rendered = caplog.text + repr([record.__dict__ for record in records])
    assert "query-token-canary" not in rendered
    assert "query-code-canary" not in rendered
    assert "nested-access-canary" not in rendered
    assert "nested-secret-canary" not in rendered
    assert records[-1].route == "/mcp"
    assert records[-1].correlation_id == "request-123"


async def test_unusable_published_key_is_unavailable_not_a_user_credential_failure(
    surface,
):
    surface.state["jwks"] = [
        {"kid": "key-1", "kty": "RSA", "e": "AQAB", "alg": "RS256"}
    ]
    response = await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": "ping"},
        headers=bearer(surface),
    )
    assert response.status == 503
    assert "WWW-Authenticate" not in response.headers
    assert surface.server.calls == []


# ALY-25.2: transport 503s are logged and counted exactly once (AC-02, AC-08)


class _Records(logging.Handler):
    def __init__(self):
        super().__init__(level=logging.DEBUG)
        self.records = []

    def emit(self, record):
        self.records.append(record)

    def errors(self):
        return [r for r in self.records if r.levelno == logging.ERROR]


@pytest.fixture
def records():
    handler = _Records()
    logger = logging.getLogger("allye_mcp")
    previous = logger.level
    logger.setLevel(logging.DEBUG)
    logger.addHandler(handler)
    observability.reset_503_counts()
    try:
        yield handler
    finally:
        logger.removeHandler(handler)
        logger.setLevel(previous)
        observability.reset_503_counts()


async def _ping(surface, headers=None):
    return await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": "ping"},
        headers=headers if headers is not None else bearer(surface),
    )


async def test_api_boundary_503_from_grant_check_is_counted_once(surface, records):
    surface.state["grant_status"] = 503
    surface.state["grant_code"] = "MCP_AUTH_UNAVAILABLE"

    response = await _ping(surface)

    assert response.status == 503
    assert (await response.json())["error"]["message"]["code"] == "MCP_AUTH_UNAVAILABLE"
    [error] = records.errors()
    assert error.site == "api_client"
    assert error.cause == "boundary_auth_unavailable"
    assert error.endpoint == "/api/internal/mcp/grants/check"
    assert observability.allye_503_counts() == {
        ("allye-mcp", "api_client", "boundary_auth_unavailable"): 1
    }


async def test_jwks_outage_with_unknown_kid_is_recorded(surface, records):
    surface.state["jwks_status"] = 503
    now = int(time.time())
    other_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    token = jwt.encode(
        {
            "iss": ISSUER,
            "sub": "user-1",
            "aud": RESOURCE,
            "client_id": "client-1",
            "tenant_id": "tenant-1",
            "grant_id": "grant-1",
            "scope": "mcp:tools",
            "exp": now + 3600,
            "iat": now,
        },
        other_key,
        algorithm="RS256",
        headers={"kid": "key-unknown", "typ": "at+jwt"},
    )

    response = await _ping(surface, {"Authorization": f"Bearer {token}"})

    assert response.status == 503
    [error] = records.errors()
    assert error.site == "transport_auth"
    assert error.cause == "jwks_unavailable"
    assert error.request_id.startswith("mcp-request-")
    assert token not in " ".join(
        r.getMessage() + repr(r.__dict__) for r in records.records
    )
    assert observability.allye_503_counts() == {
        ("allye-mcp", "transport_auth", "jwks_unavailable"): 1
    }


async def test_unexpected_validator_error_is_recorded(surface, records, monkeypatch):
    def broken(_self, _token):
        raise RuntimeError("validator exploded")

    monkeypatch.setattr(JWTValidator, "validate", broken)

    response = await _ping(surface)

    assert response.status == 503
    [error] = records.errors()
    assert error.cause == "jwt_validator_error"
    assert error.error_class == "RuntimeError"
    assert "validator exploded" in error.getMessage()
    assert observability.allye_503_counts() == {
        ("allye-mcp", "transport_auth", "jwt_validator_error"): 1
    }


async def test_unexpected_grant_check_error_is_recorded(surface, records, monkeypatch):
    def broken(*_args):
        raise KeyError("grant lookup exploded")

    monkeypatch.setattr(AllyeApiClient, "check_grant", broken)

    response = await _ping(surface)

    assert response.status == 503
    [error] = records.errors()
    assert error.site == "transport_grant"
    assert error.cause == "grant_check_error"
    assert error.error_class == "KeyError"
    assert observability.allye_503_counts() == {
        ("allye-mcp", "transport_grant", "grant_check_error"): 1
    }


@pytest.mark.parametrize(
    "override",
    [
        {"tenant_id": ""},
        {"scopes": "mcp:tools"},
        {"expires_at": "not-a-date"},
    ],
)
async def test_invalid_grant_response_is_recorded(surface, records, override):
    surface.state["grant_overrides"] = override

    response = await _ping(surface)

    assert response.status == 503
    [error] = records.errors()
    assert error.site == "transport_grant"
    assert error.cause == "grant_response_invalid"
    assert observability.allye_503_counts() == {
        ("allye-mcp", "transport_grant", "grant_response_invalid"): 1
    }


# -------------------------------------------------------------------
# ALY-25.4: 503 body carries requestId + retryable; new codes keep credentials
# -------------------------------------------------------------------


def _downstream_call(surface):
    return surface.client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": {"name": "downstream-boundary", "arguments": {}},
        },
        headers=bearer(surface),
    )


@pytest.mark.parametrize("api_status", [500, 502, 302])
async def test_allye_api_business_5xx_is_503_unavailable_without_challenge(
    surface, api_status
):
    surface.state["downstream_status"] = api_status
    surface.state["downstream_code"] = "SOMETHING_ELSE"
    response = await _downstream_call(surface)

    assert response.status == 503
    assert "WWW-Authenticate" not in response.headers
    message = (await response.json())["error"]["message"]
    assert message["code"] == "ALLYE_API_UNAVAILABLE"
    assert message["retryable"] is True
    assert message["requestId"].startswith("mcp-request-")


async def test_allye_api_downstream_boundary_503_keeps_auth_code_and_request_id(
    surface,
):
    surface.state["downstream_status"] = 503
    surface.state["downstream_code"] = "MCP_AUTH_UNAVAILABLE"
    response = await _downstream_call(surface)

    assert response.status == 503
    assert "WWW-Authenticate" not in response.headers
    message = (await response.json())["error"]["message"]
    assert message["code"] == "MCP_AUTH_UNAVAILABLE"
    assert message["retryable"] is True
    assert message["requestId"].startswith("mcp-request-")


async def test_allye_api_grant_check_503_body_has_request_id_and_retryable(surface):
    surface.state["grant_status"] = 503
    surface.state["grant_code"] = "MCP_AUTH_UNAVAILABLE"
    response = await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
        headers=bearer(surface),
    )
    assert response.status == 503
    assert "WWW-Authenticate" not in response.headers
    message = (await response.json())["error"]["message"]
    assert message["code"] == "MCP_AUTH_UNAVAILABLE"
    assert message["retryable"] is True
    assert message["requestId"].startswith("mcp-request-")


async def test_allye_api_jwks_503_body_reuses_the_logged_request_id(surface, records):
    surface.state["jwks_status"] = 503
    now = int(time.time())
    other_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    token = jwt.encode(
        {
            "iss": ISSUER,
            "sub": "user-1",
            "aud": RESOURCE,
            "client_id": "client-1",
            "tenant_id": "tenant-1",
            "grant_id": "grant-1",
            "scope": "mcp:tools",
            "exp": now + 3600,
            "iat": now,
        },
        other_key,
        algorithm="RS256",
        headers={"kid": "key-unknown", "typ": "at+jwt"},
    )
    response = await _ping(surface, {"Authorization": f"Bearer {token}"})

    assert response.status == 503
    assert "WWW-Authenticate" not in response.headers
    message = (await response.json())["error"]["message"]
    assert message["code"] == "MCP_AUTH_UNAVAILABLE"
    assert message["retryable"] is True
    [error] = records.errors()
    assert message["requestId"] == error.request_id


async def test_allye_api_401_and_403_bodies_are_unchanged(surface):
    surface.state["grant_status"] = 401
    surface.state["grant_code"] = "MCP_GRANT_INVALID"
    response = await surface.client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
        headers=bearer(surface),
    )
    assert response.status == 401
    assert "WWW-Authenticate" in response.headers
    message = (await response.json())["error"]["message"]
    assert set(message) == {"code", "message"}


_NOT_PROCESSED = (
    "The request was not processed (nothing was saved); it is safe to retry."
)


async def test_transport_503s_say_not_processed_and_safe_to_retry(
    surface, records, monkeypatch
):
    def broken(_self, _token):
        raise RuntimeError("validator exploded")

    monkeypatch.setattr(JWTValidator, "validate", broken)
    response = await _ping(surface)
    assert response.status == 503
    message = (await response.json())["error"]["message"]["message"]
    assert _NOT_PROCESSED in message
    assert "validator exploded" not in message


async def test_grant_check_api_503_says_not_processed_keeping_code(surface):
    surface.state["grant_status"] = 503
    surface.state["grant_code"] = "MCP_AUTH_UNAVAILABLE"
    response = await _ping(surface)
    body = (await response.json())["error"]["message"]
    assert body["code"] == "MCP_AUTH_UNAVAILABLE"
    assert _NOT_PROCESSED in body["message"]
