# SPDX-License-Identifier: Elastic-2.0
"""Unit tests for allye_mcp.infrastructure.allye_api.client — AllyeApiClient core methods."""

from __future__ import annotations

import json
import logging
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from allye_mcp.infrastructure.allye_api.client import (
    AllyeApiClient,
    AllyeApiError,
    _strip_none,
    _to_query_value,
)
from allye_mcp.infrastructure import observability
from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.infrastructure.request_context import (
    McpPrincipal,
    _session_store,
    request_scope,
)

# -------------------------------------------------------------------
# Helper functions
# -------------------------------------------------------------------


class TestToQueryValue:
    """Test _to_query_value conversions."""

    def test_bool_true(self):
        assert _to_query_value(True) == "true"

    def test_bool_false(self):
        assert _to_query_value(False) == "false"

    def test_list_joined(self):
        assert _to_query_value(["a", "b", "c"]) == "a,b,c"

    def test_tuple_joined(self):
        assert _to_query_value(("x", "y")) == "x,y"

    def test_set_joined(self):
        result = _to_query_value({"a"})
        assert result == "a"

    def test_string_passthrough(self):
        assert _to_query_value("hello") == "hello"

    def test_int_passthrough(self):
        assert _to_query_value(42) == 42

    def test_none_passthrough(self):
        assert _to_query_value(None) is None


class TestStripNone:
    """Test client-level _strip_none (different from service_base)."""

    def test_removes_none_values(self):
        result = _strip_none({"a": 1, "b": None, "c": "x"})
        assert result == {"a": 1, "c": "x"}

    def test_converts_values_via_to_query_value(self):
        result = _strip_none({"flag": True, "items": ["a", "b"]})
        assert result == {"flag": "true", "items": "a,b"}

    def test_empty_dict(self):
        assert _strip_none({}) == {}

    def test_all_none(self):
        assert _strip_none({"a": None, "b": None}) == {}


SUBMISSION_MATRIX = json.loads(
    (
        Path(__file__).resolve().parents[1]
        / "fixtures"
        / "tema-2262-submission-matrix.json"
    ).read_text()
)

# -------------------------------------------------------------------
# AllyeApiClient
# -------------------------------------------------------------------


class TestSkillReleaseHistoryClient:
    def test_forwards_release_history_filters_and_content_option(self):
        client = _make_client()
        with patch.object(
            AllyeApiClient, "_request_with_team", return_value={}
        ) as request:
            client.list_skill_releases(
                "skill-1", status="deprecated", limit=2, offset=3, team_id="team-1"
            )
            client.get_skill_release(
                "skill-1", "release-1", include_content=True, team_id="team-1"
            )

        assert request.call_args_list[0].args == ("GET", "/api/skills/skill-1/releases")
        assert request.call_args_list[0].kwargs == {
            "team_id": "team-1",
            "params": {"status": "deprecated", "limit": 2, "offset": 3},
        }
        assert request.call_args_list[1].args == (
            "GET",
            "/api/skills/skill-1/releases/release-1",
        )
        assert request.call_args_list[1].kwargs == {
            "team_id": "team-1",
            "params": {"content": "true"},
        }


class TestSkillDistributionRollbackClient:
    def test_route_skill_id_overrides_an_untrusted_payload_skill_id_and_keeps_team_context(
        self,
    ):
        client = _make_client()
        with patch.object(
            AllyeApiClient, "_request", return_value={"status": "pending"}
        ) as request:
            result = client.request_skill_distribution_rollback(
                "route-skill",
                {
                    "skillId": "body-skill",
                    "targetReleaseId": "release-1",
                    "runtime": "codex",
                    "target": "workspace:/repo",
                    "observedHash": "a" * 64,
                    "idempotencyKey": "rollback-1",
                    "reason": None,
                },
                team_id="team-1",
            )

        assert result == {"status": "pending"}
        assert request.call_args.args == (
            "POST",
            "/api/skills/route-skill/distributions/rollback",
        )
        assert request.call_args.kwargs == {
            "params": None,
            "json": {
                "skillId": "route-skill",
                "targetReleaseId": "release-1",
                "runtime": "codex",
                "target": "workspace:/repo",
                "observedHash": "a" * 64,
                "idempotencyKey": "rollback-1",
            },
            "headers": {"X-Team-Id": "team-1"},
        }


class TestSkillListFilters:
    def test_uses_canonical_filter_names_and_aliases(self):
        client = _make_client()
        with patch.object(
            AllyeApiClient, "_request_with_team", return_value=[]
        ) as request:
            client.list_skills(
                team_id="team-1",
                scope="team",
                category="backend",
                owner_id="team-1",
                status="approved",
                runtime="codex",
                query="deploy",
                limit=7,
                offset=3,
                orderBy="updated_at",
            )

        request.assert_called_once_with(
            "GET",
            "/api/skills",
            team_id="team-1",
            params={
                "scope": "team",
                "category": "backend",
                "ownerId": "team-1",
                "lifecycle": "approved",
                "runtime": "codex",
                "query": "deploy",
                "limit": 7,
                "offset": 3,
                "orderBy": "updated_at",
            },
        )


class TestSkillEditorGrants:
    def test_uses_maintainers_compatibility_route_and_selected_team_header(self):
        client = _make_client()
        with patch.object(
            AllyeApiClient, "_request_with_team", return_value={}
        ) as request:
            client.list_skill_grants("skill-1", team_id="team-1")
            client.grant_skill("skill-1", "user-1", team_id="team-1")
            client.revoke_skill_grant("skill-1", "user-1", team_id="team-1")

        assert request.call_args_list[0].args == (
            "GET",
            "/api/skills/skill-1/maintainers",
        )
        assert request.call_args_list[0].kwargs == {"team_id": "team-1"}
        assert request.call_args_list[1].args == (
            "POST",
            "/api/skills/skill-1/maintainers",
        )
        assert request.call_args_list[1].kwargs == {
            "team_id": "team-1",
            "json": {"user_id": "user-1"},
        }
        assert request.call_args_list[2].args == (
            "DELETE",
            "/api/skills/skill-1/maintainers/user-1",
        )
        assert request.call_args_list[2].kwargs == {"team_id": "team-1"}


class TestSkillSubmissions:
    @pytest.mark.parametrize("status", SUBMISSION_MATRIX["errorCodes"].values())
    def test_get_submission_preserves_api_error_code_and_message(self, status):
        client = _make_client()
        error = AllyeApiError(
            f"HTTP {status} calling /api/skills/{SUBMISSION_MATRIX['skillId']}/submissions/{SUBMISSION_MATRIX['submissionId']}: error"
        )
        with patch.object(
            AllyeApiClient, "_request_with_team", side_effect=error
        ) as request:
            with pytest.raises(AllyeApiError, match=f"HTTP {status}"):
                client.get_skill_submission(
                    SUBMISSION_MATRIX["skillId"],
                    SUBMISSION_MATRIX["submissionId"],
                    team_id=SUBMISSION_MATRIX["otherTeamId"],
                )
        request.assert_called_once_with(
            "GET",
            f"/api/skills/{SUBMISSION_MATRIX['skillId']}/submissions/{SUBMISSION_MATRIX['submissionId']}",
            team_id=SUBMISSION_MATRIX["otherTeamId"],
        )

    def test_submits_for_review_with_explicit_api_payload_and_selected_team(self):
        client = _make_client()
        with patch.object(
            AllyeApiClient, "_request_with_team", return_value={"status": "pending"}
        ) as request:
            result = client.submit_skill_for_review(
                "skill-1",
                revision_id="revision-1",
                scope="team",
                tenant_id="tenant-1",
                skill_team_id="team-1",
                comment="Please review",
                team_id="team-1",
            )

        assert result == {"status": "pending"}
        request.assert_called_once_with(
            "POST",
            "/api/skills/skill-1/submissions",
            team_id="team-1",
            json={
                "revisionId": "revision-1",
                "scope": "team",
                "tenantId": "tenant-1",
                "teamId": "team-1",
                "comment": "Please review",
            },
        )

    def test_gets_submission_by_immutable_submission_id(self):
        client = _make_client()
        with patch.object(
            AllyeApiClient,
            "_request_with_team",
            return_value={"submission_id": "submission-1"},
        ) as request:
            result = client.get_skill_submission(
                "skill-1", "submission-1", team_id="team-1"
            )

        assert result == {"submission_id": "submission-1"}
        request.assert_called_once_with(
            "GET",
            "/api/skills/skill-1/submissions/submission-1",
            team_id="team-1",
        )


class TestPersonalSkillFork:
    def test_forwards_explicit_release_and_name_to_personal_fork_endpoint(self):
        client = _make_client()
        with patch.object(
            AllyeApiClient, "_request_with_team", return_value={"id": "fork-1"}
        ) as request:
            result = client.fork_personal_skill(
                "skill-1", "release-1", name="Personal copy"
            )

        assert result == {"id": "fork-1"}
        request.assert_called_once_with(
            "POST",
            "/api/skills/skill-1/fork",
            team_id=None,
            json={
                "scope": "personal",
                "source_release_id": "release-1",
                "name": "Personal copy",
            },
        )


def _make_client(**kwargs) -> AllyeApiClient:
    return AllyeApiClient(
        base_url=kwargs.get("base_url", "https://api.example.com"),
        personal_access_token=kwargs.get("personal_access_token", "pat_test123"),
        timeout=kwargs.get("timeout", 30.0),
    )


def _mock_http_on(client: AllyeApiClient, response: MagicMock) -> MagicMock:
    """Replace the HttpClient._session.request with a mock returning `response`.

    Because HttpClient uses slots=True, we can't set attributes directly.
    Instead we mock the underlying _session.request method.
    """
    mock_session_request = MagicMock(return_value=response)
    client._http._session.request = mock_session_request
    return mock_session_request


def _make_response(status_code=200, json_data=None, ok=True):
    resp = MagicMock()
    resp.status_code = status_code
    resp.ok = ok
    resp.json.return_value = json_data if json_data is not None else {}
    resp.text = "error text"
    resp.headers = {}
    return resp


class TestBuildParams:
    """Test _build_params helper."""

    def test_required_params_included(self):
        client = _make_client()
        params = client._build_params(required={"id": "123"})
        assert params == {"id": "123"}

    def test_required_none_raises(self):
        client = _make_client()
        with pytest.raises(ValueError, match="Missing required"):
            client._build_params(required={"id": None})

    def test_optional_none_excluded(self):
        client = _make_client()
        params = client._build_params(optional={"q": None, "limit": 10})
        assert params == {"limit": 10}

    def test_combined_required_and_optional(self):
        client = _make_client()
        params = client._build_params(
            required={"id": "abc"},
            optional={"q": "test", "skip": None},
        )
        assert params == {"id": "abc", "q": "test"}

    def test_converts_values(self):
        client = _make_client()
        params = client._build_params(optional={"active": True})
        assert params == {"active": "true"}


class TestRequestMethod:
    """Test _request internal method."""

    def test_returns_data_key_from_response(self):
        client = _make_client()
        resp = _make_response(json_data={"data": {"id": "1"}})
        _mock_http_on(client, resp)

        result = client._request("GET", "/test")
        assert result == {"id": "1"}

    def test_returns_full_payload_when_no_data_key(self):
        client = _make_client()
        resp = _make_response(json_data={"result": "ok"})
        _mock_http_on(client, resp)

        result = client._request("GET", "/test")
        assert result == {"result": "ok"}

    def test_returns_none_on_204(self):
        client = _make_client()
        resp = _make_response(status_code=204)
        _mock_http_on(client, resp)

        result = client._request("DELETE", "/test")
        assert result is None


class TestListMembers:
    """list_members normalizes the (double-nested) /members envelope."""

    def test_unwraps_double_nested_members(self):
        client = _make_client()
        members = [{"id": "u1", "name": "Alice", "email": "a@x.com"}]
        # /members nests the array one level deeper than most endpoints;
        # _request peels one `data`, leaving {data: [...], pagination}.
        resp = _make_response(json_data={"data": {"data": members, "pagination": {}}})
        _mock_http_on(client, resp)

        assert client.list_members(team_id="team-1") == members

    def test_handles_flat_members_list(self):
        client = _make_client()
        members = [{"id": "u2", "name": "Bob"}]
        resp = _make_response(json_data={"data": members})
        _mock_http_on(client, resp)

        assert client.list_members(team_id="team-1") == members

    def test_raises_on_error_status(self):
        client = _make_client()
        resp = _make_response(
            status_code=404,
            ok=False,
            json_data={"error": {"statusCode": 404, "message": "Not found"}},
        )
        _mock_http_on(client, resp)

        with pytest.raises(AllyeApiError, match="404"):
            client._request("GET", "/test")

    def test_preserves_the_api_retirement_diagnostic_fields(self):
        client = _make_client()
        resp = _make_response(
            status_code=410,
            ok=False,
            json_data={
                "statusCode": 410,
                "code": "MARKETPLACE_RETIRED",
                "message": "The public marketplace was retired; use the internal Skills library.",
            },
        )
        _mock_http_on(client, resp)

        with pytest.raises(AllyeApiError) as raised:
            client._request("GET", "/api/skills?scope=marketplace")

        error = raised.value
        assert error.status_code == 410
        assert error.code == "MARKETPLACE_RETIRED"
        assert error.api_message == (
            "The public marketplace was retired; use the internal Skills library."
        )

    def test_unwraps_nested_error_message(self):
        client = _make_client()
        resp = _make_response(
            status_code=400,
            ok=False,
            json_data={
                "error": {
                    "statusCode": 400,
                    "message": {"code": "VALIDATION", "message": "Invalid input"},
                }
            },
        )
        _mock_http_on(client, resp)

        with pytest.raises(AllyeApiError, match="Invalid input"):
            client._request("POST", "/test")


class TestSkillResolveClient:
    def test_url_encodes_slug_segment(self):
        client = _make_client()
        resp = _make_response(json_data={"data": {"selected": None}})
        mock_req = _mock_http_on(client, resp)

        client.resolve_skill("deploy/production", team_id=None)

        assert mock_req.call_args.kwargs["url"].endswith(
            "/api/skills/resolve/deploy%2Fproduction"
        )


class TestSetActiveTeam:
    """Team selection changes observable outbound behavior."""

    def setup_method(self):
        _session_store.clear()

    def teardown_method(self):
        _session_store.clear()

    # Retargeted (ALY-16 BR-01, AC-15): the client has no team selector at
    # all, and neither STDIO nor HTTP ever sends a session/default team.
    def test_stdio_client_has_no_selector_and_sends_no_team(self):
        accepted = (200, {"data": []}, "application/json")
        with _api_server([accepted, accepted]) as (base_url, captured):
            client = AllyeApiClient(base_url, "stdio-pat")
            assert not hasattr(client, "set_active_team")
            client.get_profile()
            client.get_profile()

        assert captured[0]["team"] is None
        assert captured[1]["team"] is None

    def test_http_client_has_no_selector_and_sends_no_team(self):
        accepted = (200, {"data": []}, "application/json")
        with _api_server([accepted]) as (base_url, captured):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                assert not hasattr(client, "set_active_team")
                client.get_profile()

        assert captured[0]["team"] is None


class TestDefaultTeam:
    """GET /api/user-settings/default-team (ALY-16 D-02)."""

    def _client_returning(self, payload):
        client = _make_client()
        resp = _make_response(json_data=payload)
        return client, _mock_http_on(client, resp)

    def test_returns_the_unwrapped_team(self):
        team = {"id": "t-1", "name": "Dev", "prefix": "DEV"}
        client, mock_req = self._client_returning({"data": {"team": team}})
        assert client.get_default_team() == team
        call_kwargs = mock_req.call_args.kwargs
        assert call_kwargs["method"] == "GET"
        assert call_kwargs["url"].endswith("/api/user-settings/default-team")
        assert "X-Team-Id" not in (call_kwargs.get("headers") or {})

    @pytest.mark.parametrize(
        "payload",
        [
            {"data": {"team": None}},
            {"data": {}},
            {"data": {"team": "not-a-dict"}},
            {"data": {"team": {"name": "no id"}}},
        ],
    )
    def test_returns_none_without_a_usable_team(self, payload):
        client, _ = self._client_returning(payload)
        assert client.get_default_team() is None

    def test_tolerates_a_non_dict_response(self):
        client = _make_client()
        with patch.object(AllyeApiClient, "_request", return_value=["x"]):
            assert client.get_default_team() is None


class TestSetDefaultTeam:
    """PUT /api/user-settings/default-team (ALY-16 BR-04, AC-06)."""

    def test_puts_the_team_id_without_team_header_and_unwraps_team(self):
        team = {"id": "t-1", "name": "Dev", "prefix": "DEV"}
        client = _make_client()
        mock_req = _mock_http_on(
            client, _make_response(json_data={"data": {"team": team}})
        )
        assert client.set_default_team("t-1") == team
        call_kwargs = mock_req.call_args.kwargs
        assert call_kwargs["method"] == "PUT"
        assert call_kwargs["url"].endswith("/api/user-settings/default-team")
        assert call_kwargs["json"] == {"team_id": "t-1"}
        assert "X-Team-Id" not in (call_kwargs.get("headers") or {})

    def test_clearing_sends_null_and_returns_none(self):
        client = _make_client()
        mock_req = _mock_http_on(
            client, _make_response(json_data={"data": {"team": None}})
        )
        assert client.set_default_team(None) is None
        assert mock_req.call_args.kwargs["json"] == {"team_id": None}


class TestSimpleEndpoints:
    """Test a few representative endpoint methods to validate wiring."""

    def _mock_client(self):
        client = _make_client()
        resp = _make_response(json_data={"data": {"status": "ok"}})
        mock_req = _mock_http_on(client, resp)
        return client, mock_req

    def test_get_health(self):
        client, mock_req = self._mock_client()
        result = client.get_health()
        assert result == {"status": "ok"}
        call_kwargs = mock_req.call_args.kwargs
        assert call_kwargs["url"] == "https://api.example.com/health"

    def test_get_profile(self):
        client, mock_req = self._mock_client()
        client.get_profile()
        call_kwargs = mock_req.call_args.kwargs
        assert "/api/auth/profile" in call_kwargs["url"]

    def test_get_profile_requests_no_documents(self):
        client, mock_req = self._mock_client()
        client.get_profile()
        assert "include" not in (mock_req.call_args.kwargs.get("params") or {})
        assert not [name for name in dir(client) if "document" in name]

    # TEMA-2108: GET /memories/preferences (pinned preferences briefing)
    def test_get_preferences(self):
        client, mock_req = self._mock_client()
        client.get_preferences()
        call_kwargs = mock_req.call_args.kwargs
        assert call_kwargs["method"] == "GET"
        assert "/api/memories/preferences" in call_kwargs["url"]

    def test_get_preferences_sets_team_header(self):
        client, mock_req = self._mock_client()
        client.get_preferences(team_id="team-123")
        call_kwargs = mock_req.call_args.kwargs
        headers = call_kwargs.get("headers") or {}
        assert headers.get("X-Team-Id") == "team-123"


class RotatingServiceCredentials:
    def __init__(self):
        self.token = "stale-service-token"
        self.invalidations = 0

    def get_token(self):
        return self.token

    def invalidate(self):
        self.invalidations += 1
        self.token = "fresh-service-token"


@contextmanager
def _api_server(responses, *, delay=0.0):
    captured = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length)
            captured.append(
                {
                    "path": self.path,
                    "authorization": self.headers.get("Authorization"),
                    "grant": self.headers.get("X-Allye-Grant-Id"),
                    "resource": self.headers.get("X-Allye-Mcp-Resource"),
                    "team": self.headers.get("X-Team-Id"),
                    "request_id": self.headers.get("X-Request-Id"),
                    "body": json.loads(body) if body else None,
                }
            )
            status, payload, content_type = responses[
                min(len(captured) - 1, len(responses) - 1)
            ]
            encoded = (
                json.dumps(payload).encode()
                if content_type == "application/json"
                else str(payload).encode()
            )
            if delay:
                time.sleep(delay)
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            try:
                self.wfile.write(encoded)
            except BrokenPipeError:
                pass

        do_GET = do_POST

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


def _delegated_principal():
    return McpPrincipal(
        issuer="https://api.allye.app/oauth/v2",
        user_id="user-a",
        tenant_id="tenant-a",
        client_id="public-client",
        resource="https://mcp.allye.app/mcp",
        grant_id="grant-a",
        scopes=("mcp:tools",),
        expires_at=2_000_000_000,
    )


class TestDelegatedApiBoundary:
    def setup_method(self):
        _session_store.clear()

    def teardown_method(self):
        _session_store.clear()

    def test_check_grant_authenticates_before_principal_and_returns_envelope_data(self):
        credentials = RotatingServiceCredentials()
        response = (
            200,
            {
                "data": {
                    "grant_id": "grant-a",
                    "user_id": "user-a",
                    "tenant_id": "tenant-a",
                    "client_id": "public-client",
                    "resource": "https://mcp.allye.app/mcp",
                    "scopes": ["mcp:tools"],
                    "expires_at": "2026-09-10T00:00:00.000Z",
                }
            },
            "application/json",
        )
        with _api_server([response]) as (base_url, captured):
            client = AllyeApiClient(base_url, None, service_credentials=credentials)
            result = client.check_grant("grant-a", "https://mcp.allye.app/mcp")

        assert result["grant_id"] == "grant-a"
        assert captured[0]["authorization"] == "Bearer stale-service-token"
        assert captured[0]["grant"] == "grant-a"
        assert captured[0]["resource"] == "https://mcp.allye.app/mcp"
        assert captured[0]["body"] == {
            "grant_id": "grant-a",
            "resource": "https://mcp.allye.app/mcp",
        }

    def test_explicit_service_guard_401_invalidates_and_retries_exactly_once(self):
        credentials = RotatingServiceCredentials()
        refused = (
            401,
            {
                "error": {
                    "statusCode": 401,
                    "message": {
                        "code": "MCP_SERVICE_UNAUTHORIZED",
                        "message": "service token rejected",
                    },
                }
            },
            "application/json",
        )
        accepted = (200, {"data": {"grant_id": "grant-a"}}, "application/json")
        with _api_server([refused, accepted]) as (base_url, captured):
            client = AllyeApiClient(base_url, None, service_credentials=credentials)
            assert client.check_grant("grant-a", "https://mcp.allye.app/mcp") == {
                "grant_id": "grant-a"
            }

        assert credentials.invalidations == 1
        assert [item["authorization"] for item in captured] == [
            "Bearer stale-service-token",
            "Bearer fresh-service-token",
        ]

    def test_second_explicit_service_guard_401_stops_without_third_attempt(self):
        credentials = RotatingServiceCredentials()
        refused = (
            401,
            {
                "error": {
                    "statusCode": 401,
                    "message": {
                        "code": "MCP_SERVICE_UNAUTHORIZED",
                        "message": "service token rejected",
                    },
                }
            },
            "application/json",
        )
        with _api_server([refused]) as (base_url, captured):
            client = AllyeApiClient(base_url, None, service_credentials=credentials)
            with pytest.raises(McpHttpError) as raised:
                client.check_grant("grant-a", "https://mcp.allye.app/mcp")

        assert raised.value.status_code == 503
        assert raised.value.code == "MCP_SERVICE_UNAUTHORIZED"
        assert credentials.invalidations == 1
        assert len(captured) == 2

    def test_unknown_401_is_integration_unavailable_and_is_not_retried(self):
        unknown = (
            401,
            {"error": {"statusCode": 401, "message": "unauthorized"}},
            "application/json",
        )
        credentials = RotatingServiceCredentials()
        with _api_server([unknown]) as (base_url, captured):
            client = AllyeApiClient(base_url, None, service_credentials=credentials)
            with pytest.raises(McpHttpError) as raised:
                client.check_grant("grant-a", "https://mcp.allye.app/mcp")

        assert raised.value.status_code == 503
        assert raised.value.code == "MCP_AUTH_UNAVAILABLE"
        assert credentials.invalidations == 0
        assert len(captured) == 1

    def test_non_json_503_is_operational_and_is_not_retried(self):
        credentials = RotatingServiceCredentials()
        with _api_server([(503, "<html>proxy down</html>", "text/html")]) as (
            base_url,
            captured,
        ):
            client = AllyeApiClient(base_url, None, service_credentials=credentials)
            with pytest.raises(McpHttpError) as raised:
                client.check_grant("grant-a", "https://mcp.allye.app/mcp")

        assert raised.value.status_code == 503
        assert raised.value.code == "MCP_AUTH_UNAVAILABLE"
        assert len(captured) == 1

    def test_business_error_remains_allye_api_error(self):
        business = (
            422,
            {
                "error": {
                    "statusCode": 422,
                    "message": {
                        "code": "TEAM_SELECTION_REQUIRED",
                        "message": "Choose a team",
                    },
                }
            },
            "application/json",
        )
        with _api_server([business]) as (base_url, _captured):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(AllyeApiError) as raised:
                    client.list_tasks()

        assert raised.value.status_code == 422
        assert raised.value.code == "TEAM_SELECTION_REQUIRED"

    def test_profile_omits_stale_team_so_memberships_can_be_refreshed(self):
        accepted = (200, {"data": {"teams": []}}, "application/json")
        with _api_server([accepted]) as (base_url, captured):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                client.get_profile()

        assert captured[0]["team"] is None

    @pytest.mark.parametrize(
        ("api_status", "code", "external_status", "required_scope"),
        [
            (401, "MCP_GRANT_INVALID", 401, None),
            (403, "MCP_INSUFFICIENT_SCOPE", 403, "mcp:tools"),
            (403, "MCP_FORBIDDEN", 403, None),
            (503, "MCP_AUTH_UNAVAILABLE", 503, None),
        ],
    )
    def test_c5_boundary_errors_escape_with_canonical_status(
        self, api_status, code, external_status, required_scope
    ):
        response = (
            api_status,
            {
                "error": {
                    "statusCode": api_status,
                    "message": {"code": code, "message": "boundary refused"},
                }
            },
            "application/json",
        )
        with _api_server([response]) as (base_url, captured):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(McpHttpError) as raised:
                    client.list_tasks()

        assert raised.value.status_code == external_status
        assert raised.value.code == code
        assert raised.value.required_scope == required_scope
        assert len(captured) == 1

    @pytest.mark.parametrize(
        ("code", "details"),
        [
            (
                "MISSING_PERMISSION",
                {"required": ["projects:update"], "mode": "any"},
            ),
            (
                "FORBIDDEN_TEAM",
                {"team_id": "team-2", "required": "projects:manage"},
            ),
            ("COMMENT_NOT_AUTHOR", {"id": "c-1", "action": "edit"}),
            # ALY-16 AC-06: PUT default-team for a team the caller is not in.
            ("TEAM_NOT_MEMBER", {"team_id": "team-9"}),
            # ALY-344 D-01: a creation refused by the plan.
            (
                "PLAN_LIMIT_REACHED",
                {"feature": "max_memories", "limit": 100, "current": 100},
            ),
        ],
    )
    def test_business_403_codes_reach_the_tool_as_api_errors(self, code, details):
        response = (
            403,
            {
                "error": {
                    "statusCode": 403,
                    "message": {
                        "code": code,
                        "message": "Insufficient permissions",
                        "details": details,
                    },
                }
            },
            "application/json",
        )
        with _api_server([response]) as (base_url, captured):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(AllyeApiError) as raised:
                    client.list_tasks()

        assert not isinstance(raised.value, McpHttpError)
        assert raised.value.status_code == 403
        assert raised.value.code == code
        assert raised.value.api_message == "Insufficient permissions"
        assert raised.value.details == details

    @pytest.mark.parametrize(
        "body",
        [{"code": "SOMETHING_ELSE", "message": "no"}, {"message": "no"}],
    )
    def test_unknown_403_code_stays_mcp_forbidden(self, body):
        response = (403, {"error": {"message": body}}, "application/json")
        with _api_server([response]) as (base_url, captured):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(McpHttpError) as raised:
                    client.list_tasks()
        assert raised.value.status_code == 403
        assert raised.value.code == "MCP_FORBIDDEN"

    def test_validation_failed_400_keeps_string_message_and_fields(self):
        fields = [{"field": "title", "constraints": ["isString"], "messages": ["bad"]}]
        response = (
            400,
            {
                "error": {
                    "statusCode": 400,
                    "message": {
                        "code": "VALIDATION_FAILED",
                        "message": "Validation failed: bad",
                        "details": {"fields": fields},
                    },
                }
            },
            "application/json",
        )
        with _api_server([response]) as (base_url, captured):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(AllyeApiError) as raised:
                    client.list_tasks()
        assert raised.value.code == "VALIDATION_FAILED"
        assert raised.value.api_message == "Validation failed: bad"
        assert raised.value.details == {"fields": fields}

    def test_list_members_sends_the_explicit_team_in_header_and_query(self):
        accepted = (
            200,
            {"data": {"data": [], "pagination": {}}},
            "application/json",
        )
        with _api_server([accepted]) as (base_url, captured):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                assert client.list_members(team_id="team-current") == []

        assert captured[0]["team"] == "team-current"
        assert "teamId=team-current" in captured[0]["path"]

    def test_timeout_becomes_api_timeout_without_replaying_write(self):
        accepted = (200, {"data": {"id": "created"}}, "application/json")
        with _api_server([accepted], delay=0.1) as (base_url, captured):
            client = AllyeApiClient(
                base_url,
                None,
                timeout=0.01,
                service_credentials=RotatingServiceCredentials(),
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(McpHttpError) as raised:
                    client.create_todo_item({"title": "one"})
            time.sleep(0.15)

        assert raised.value.status_code == 503
        assert raised.value.code == "ALLYE_API_TIMEOUT"
        assert len(captured) == 1

    @pytest.mark.parametrize(
        ("status", "body", "content_type", "expected_status", "expected_code"),
        [
            (
                403,
                {"message": "business authorization denied"},
                "application/json",
                403,
                "MCP_FORBIDDEN",
            ),
            (403, "proxy forbidden", "text/html", 403, "MCP_FORBIDDEN"),
            (
                503,
                {
                    "error": {
                        "message": {
                            "code": "MCP_GRANT_INVALID",
                            "message": "secret-canary",
                        }
                    }
                },
                "application/json",
                503,
                "MCP_AUTH_UNAVAILABLE",
            ),
            (
                401,
                {
                    "error": {
                        "message": {"code": "MCP_FORBIDDEN", "message": "secret-canary"}
                    }
                },
                "application/json",
                503,
                "MCP_AUTH_UNAVAILABLE",
            ),
            (
                401,
                {
                    "error": {
                        "message": {
                            "code": "MCP_GRANT_INVALID",
                            "message": "secret-canary",
                        }
                    }
                },
                "application/json",
                401,
                "MCP_GRANT_INVALID",
            ),
        ],
    )
    def test_transport_status_cannot_be_downgraded_by_error_body(
        self, status, body, content_type, expected_status, expected_code
    ):
        with _api_server([(status, body, content_type)]) as (base_url, captured):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(McpHttpError) as raised:
                    client.list_tasks()
        assert raised.value.status_code == expected_status
        assert raised.value.code == expected_code
        assert "secret-canary" not in str(raised.value)
        assert len(captured) == 1


# -------------------------------------------------------------------
# ALY-25.2: 503 observability (AC-02, AC-05, AC-08, NFR-01)
# -------------------------------------------------------------------


class _Records(logging.Handler):
    def __init__(self):
        super().__init__(level=logging.DEBUG)
        self.records = []

    def emit(self, record):
        self.records.append(record)

    def errors(self):
        return [r for r in self.records if r.levelno == logging.ERROR]


@pytest.fixture
def log_sink():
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


def _refused_service():
    return (
        401,
        {
            "error": {
                "statusCode": 401,
                "message": {"code": "MCP_SERVICE_UNAUTHORIZED", "message": "no"},
            }
        },
        "application/json",
    )


def _counts():
    return observability.allye_503_counts()


class TestApiClient503Observability:
    def setup_method(self):
        _session_store.clear()

    def teardown_method(self):
        _session_store.clear()

    def test_every_attempt_sends_its_own_request_id(self, log_sink):
        accepted = (200, {"data": {"grant_id": "grant-a"}}, "application/json")
        with _api_server([_refused_service(), accepted]) as (base_url, captured):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            client.check_grant("grant-a", "https://mcp.allye.app/mcp")

        ids = [item["request_id"] for item in captured]
        assert len(ids) == 2 and all(i.startswith("mcp-request-") for i in ids)
        assert ids[0] != ids[1]
        logged = " ".join(r.getMessage() for r in log_sink.records)
        assert ids[0] in logged and ids[1] in logged
        assert _counts() == {}

    def test_read_timeout_on_save_logs_request_id_elapsed_and_counts_once(
        self, log_sink
    ):
        accepted = (200, {"data": {"id": "created"}}, "application/json")
        with _api_server([accepted], delay=0.1) as (base_url, captured):
            client = AllyeApiClient(
                base_url,
                None,
                timeout=0.02,
                service_credentials=RotatingServiceCredentials(),
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(McpHttpError) as raised:
                    client.save_memory({"content": "body-canary"}, team_id="team-1")
            time.sleep(0.15)

        assert raised.value.status_code == 503
        assert raised.value.code == "ALLYE_API_TIMEOUT"
        assert len(captured) == 1
        [record] = log_sink.errors()
        assert record.request_id == captured[0]["request_id"]
        assert record.site == "api_client"
        assert record.cause == "read_timeout"
        assert record.method == "POST"
        assert record.endpoint == "/api/memories/save"
        assert record.elapsed_ms >= 15
        assert record.error_class == "ReadTimeout"
        message = record.getMessage()
        assert captured[0]["request_id"] in message
        assert "ReadTimeout" in message
        flat = " ".join(r.getMessage() + repr(r.__dict__) for r in log_sink.records)
        for secret in ("body-canary", "stale-service-token", "Authorization"):
            assert secret not in flat
        assert _counts() == {("allye-mcp", "api_client", "read_timeout"): 1}

    def test_refused_connection_is_connect_error(self, log_sink, refused_url):
        client = AllyeApiClient(refused_url, None, timeout=1)
        with pytest.raises(McpHttpError) as raised:
            client._request("GET", "/api/tasks?token=query-canary")

        assert raised.value.code == "ALLYE_API_UNAVAILABLE"
        [record] = log_sink.errors()
        assert record.cause == "connect_error"
        assert record.endpoint == "/api/tasks"
        assert "query-canary" not in record.getMessage() + repr(record.__dict__)
        assert _counts() == {("allye-mcp", "api_client", "connect_error"): 1}

    @pytest.mark.parametrize(
        ("response", "cause", "status", "api_code"),
        [
            ((502, {"error": "bad gateway"}, "application/json"), "api_5xx", 502, None),
            ((503, "<html>down</html>", "text/html"), "api_5xx", 503, None),
            ((302, {"x": 1}, "application/json"), "api_3xx", 302, None),
            ((200, "not-json", "text/plain"), "invalid_body", 200, None),
            (
                (200, ["not", "a", "mapping"], "application/json"),
                "invalid_body",
                200,
                None,
            ),
            ((401, "<html>nope</html>", "text/html"), "api_401_no_code", 401, None),
            (
                (
                    401,
                    {"error": {"statusCode": 401, "message": "x"}},
                    "application/json",
                ),
                "api_401_no_code",
                401,
                None,
            ),
            (
                (
                    401,
                    {"error": {"message": {"code": "MCP_FORBIDDEN", "message": "x"}}},
                    "application/json",
                ),
                "boundary_code_mismatch",
                401,
                "MCP_FORBIDDEN",
            ),
            (
                (
                    503,
                    {
                        "error": {
                            "message": {"code": "MCP_AUTH_UNAVAILABLE", "message": "x"}
                        }
                    },
                    "application/json",
                ),
                "boundary_auth_unavailable",
                503,
                "MCP_AUTH_UNAVAILABLE",
            ),
            (
                (
                    500,
                    {"error": {"message": {"code": "INTERNAL", "message": "x"}}},
                    "application/json",
                ),
                "api_5xx",
                500,
                "INTERNAL",
            ),
        ],
    )
    def test_api_response_503_logs_status_and_code(
        self, log_sink, response, cause, status, api_code
    ):
        with _api_server([response]) as (base_url, captured):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(McpHttpError) as raised:
                    client.list_tasks()

        assert raised.value.status_code == 503
        [record] = log_sink.errors()
        assert record.request_id == captured[0]["request_id"]
        assert record.cause == cause
        assert record.status == status
        assert record.api_code == api_code
        assert record.method == "GET"
        assert record.elapsed_ms is not None
        assert f"status={status}" in record.getMessage()
        assert _counts() == {("allye-mcp", "api_client", cause): 1}

    def test_service_credential_refused_twice_is_recorded_once(self, log_sink):
        with _api_server([_refused_service()]) as (base_url, captured):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with pytest.raises(McpHttpError) as raised:
                client.check_grant("grant-a", "https://mcp.allye.app/mcp")

        assert raised.value.code == "MCP_SERVICE_UNAUTHORIZED"
        [record] = log_sink.errors()
        assert record.cause == "service_credential_refused"
        assert record.api_code == "MCP_SERVICE_UNAUTHORIZED"
        assert record.request_id == captured[1]["request_id"]
        assert _counts() == {
            ("allye-mcp", "api_client", "service_credential_refused"): 1
        }

    def test_check_grant_non_dict_payload_is_invalid_body(self, log_sink):
        with _api_server([(200, {"data": ["x"]}, "application/json")]) as (
            base_url,
            captured,
        ):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with pytest.raises(McpHttpError) as raised:
                client.check_grant("grant-a", "https://mcp.allye.app/mcp")

        assert raised.value.code == "MCP_AUTH_UNAVAILABLE"
        [record] = log_sink.errors()
        assert record.cause == "invalid_body"
        assert record.request_id == captured[0]["request_id"]
        assert record.endpoint == "/api/internal/mcp/grants/check"
        assert _counts() == {("allye-mcp", "api_client", "invalid_body"): 1}

    def test_business_errors_are_not_counted(self, log_sink):
        body = {"error": {"message": {"code": "NOT_FOUND", "message": "x"}}}
        with _api_server([(404, body, "application/json")]) as (base_url, _c):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(AllyeApiError):
                    client.list_tasks()
        assert log_sink.errors() == []
        assert _counts() == {}


def test_deeply_nested_5xx_body_keeps_the_503_and_still_records(log_sink):
    body = "[" * 100000 + "]" * 100000
    with _api_server([(502, body, "application/json")]) as (base_url, _captured):
        client = AllyeApiClient(
            base_url, None, service_credentials=RotatingServiceCredentials()
        )
        with request_scope(_delegated_principal()):
            with pytest.raises(McpHttpError) as raised:
                client.list_tasks()
    assert raised.value.status_code == 503
    assert raised.value.code == "ALLYE_API_UNAVAILABLE"
    assert _counts() == {("allye-mcp", "api_client", "api_5xx"): 1}
    _session_store.clear()


# -------------------------------------------------------------------
# ALY-25.4: ALLYE_API_UNAVAILABLE / ALLYE_API_TIMEOUT vs MCP_AUTH_UNAVAILABLE
# -------------------------------------------------------------------


def _boundary(status, code):
    return (
        status,
        {"error": {"statusCode": status, "message": {"code": code, "message": "m"}}},
        "application/json",
    )


class TestAllyeApiCodeMapping:
    def test_allye_api_business_connect_error_is_unavailable_pre_send(
        self, log_sink, refused_url
    ):
        client = AllyeApiClient(refused_url, None, timeout=1)
        with pytest.raises(McpHttpError) as raised:
            client._request("GET", "/api/tasks")
        error = raised.value
        assert (error.status_code, error.code) == (503, "ALLYE_API_UNAVAILABLE")
        assert error.cause == "connect_error"
        assert error.reached_api is False
        assert error.retryable is True
        [record] = log_sink.errors()
        assert error.request_id == record.request_id

    def test_allye_api_business_read_timeout_is_timeout_and_reach_unknown(
        self, log_sink
    ):
        accepted = (200, {"data": {"id": "created"}}, "application/json")
        with _api_server([accepted], delay=0.1) as (base_url, captured):
            client = AllyeApiClient(
                base_url,
                None,
                timeout=0.02,
                service_credentials=RotatingServiceCredentials(),
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(McpHttpError) as raised:
                    client.create_todo_item({"title": "one"})
            time.sleep(0.15)
        error = raised.value
        assert (error.status_code, error.code) == (503, "ALLYE_API_TIMEOUT")
        assert error.cause == "read_timeout"
        assert error.reached_api is None
        assert error.request_id == captured[0]["request_id"]
        assert len(captured) == 1

    def test_allye_api_connect_timeout_is_unavailable_never_timeout(self):
        import requests

        client = AllyeApiClient("http://127.0.0.1:1", None, timeout=1)
        with patch(
            "requests.Session.request", side_effect=requests.ConnectTimeout("x")
        ):
            with pytest.raises(McpHttpError) as raised:
                client._request("GET", "/api/tasks")
        assert raised.value.code == "ALLYE_API_UNAVAILABLE"
        assert raised.value.cause == "connect_timeout"
        assert raised.value.reached_api is False

    def test_allye_api_connection_dropped_is_unavailable(self):
        import requests

        client = AllyeApiClient("http://127.0.0.1:1", None, timeout=1)
        with patch(
            "requests.Session.request", side_effect=requests.ConnectionError("reset")
        ):
            with pytest.raises(McpHttpError) as raised:
                client._request("GET", "/api/tasks")
        assert raised.value.code == "ALLYE_API_UNAVAILABLE"
        assert raised.value.cause == "connection_dropped"
        assert raised.value.reached_api is None

    @pytest.mark.parametrize(
        ("response", "cause"),
        [
            (
                (502, {"error": {"message": "bad gateway"}}, "application/json"),
                "api_5xx",
            ),
            ((503, "<html>down</html>", "text/html"), "api_5xx"),
            (
                (500, {"error": {"message": {"code": "NOPE"}}}, "application/json"),
                "api_5xx",
            ),
            ((302, {"x": 1}, "application/json"), "api_3xx"),
            ((200, "not json", "text/html"), "invalid_body"),
            ((200, ["list"], "application/json"), "invalid_body"),
        ],
    )
    def test_allye_api_business_failures_are_unavailable(self, response, cause):
        with _api_server([response]) as (base_url, captured):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(McpHttpError) as raised:
                    client.list_tasks()
        error = raised.value
        assert (error.status_code, error.code) == (503, "ALLYE_API_UNAVAILABLE")
        assert error.cause == cause
        assert error.reached_api is None
        assert error.request_id == captured[0]["request_id"]

    def test_allye_api_5xx_with_boundary_auth_code_keeps_auth_unavailable(self):
        with _api_server([_boundary(503, "MCP_AUTH_UNAVAILABLE")]) as (base_url, _c):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(McpHttpError) as raised:
                    client.list_tasks()
        assert raised.value.code == "MCP_AUTH_UNAVAILABLE"
        assert raised.value.cause == "boundary_auth_unavailable"

    @pytest.mark.parametrize(
        ("code", "status"),
        [
            ("MCP_GRANT_INVALID", 401),
            ("MCP_FORBIDDEN", 403),
            ("MCP_INSUFFICIENT_SCOPE", 403),
        ],
    )
    def test_allye_api_5xx_body_boundary_code_with_wrong_status_is_auth_unavailable(
        self, code, status
    ):
        with _api_server([_boundary(502, code)]) as (base_url, _c):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(McpHttpError) as raised:
                    client.list_tasks()
        assert (raised.value.status_code, raised.value.code) == (
            503,
            "MCP_AUTH_UNAVAILABLE",
        )
        assert raised.value.cause == "boundary_code_mismatch"

    def test_allye_api_401_without_code_stays_auth_unavailable(self):
        unknown = (401, {"error": {"message": "unauthorized"}}, "application/json")
        with _api_server([unknown]) as (base_url, _c):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(McpHttpError) as raised:
                    client.list_tasks()
        assert raised.value.code == "MCP_AUTH_UNAVAILABLE"
        assert raised.value.cause == "api_401_no_code"

    def test_allye_api_service_credential_refused_keeps_its_code(self):
        with _api_server([_refused_service()]) as (base_url, captured):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(McpHttpError) as raised:
                    client.list_tasks()
        assert raised.value.code == "MCP_SERVICE_UNAUTHORIZED"
        assert raised.value.request_id == captured[1]["request_id"]

    def test_allye_api_check_grant_connect_error_stays_auth_unavailable(
        self, refused_url
    ):
        client = AllyeApiClient(
            refused_url,
            None,
            timeout=1,
            service_credentials=RotatingServiceCredentials(),
        )
        with pytest.raises(McpHttpError) as raised:
            client.check_grant("grant-a", "https://mcp.allye.app/mcp")
        assert raised.value.code == "MCP_AUTH_UNAVAILABLE"
        assert raised.value.cause == "connect_error"
        assert raised.value.reached_api is False

    def test_allye_api_check_grant_read_timeout_stays_auth_unavailable(self):
        accepted = (200, {"data": {"grant_id": "g"}}, "application/json")
        with _api_server([accepted], delay=0.1) as (base_url, _c):
            client = AllyeApiClient(
                base_url,
                None,
                timeout=0.02,
                service_credentials=RotatingServiceCredentials(),
            )
            with pytest.raises(McpHttpError) as raised:
                client.check_grant("grant-a", "https://mcp.allye.app/mcp")
            time.sleep(0.15)
        assert raised.value.code == "MCP_AUTH_UNAVAILABLE"
        assert raised.value.cause == "read_timeout"

    @pytest.mark.parametrize(
        "response",
        [
            (502, {"error": {"message": "bad"}}, "application/json"),
            (302, {"x": 1}, "application/json"),
            (200, "not json", "text/html"),
        ],
    )
    def test_allye_api_check_grant_other_failures_stay_auth_unavailable(self, response):
        with _api_server([response]) as (base_url, _c):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with pytest.raises(McpHttpError) as raised:
                client.check_grant("grant-a", "https://mcp.allye.app/mcp")
        assert raised.value.code == "MCP_AUTH_UNAVAILABLE"

    def test_allye_api_check_grant_non_dict_keeps_request_id_and_cause(self):
        with _api_server([(200, {"data": ["x"]}, "application/json")]) as (
            base_url,
            captured,
        ):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with pytest.raises(McpHttpError) as raised:
                client.check_grant("grant-a", "https://mcp.allye.app/mcp")
        assert raised.value.code == "MCP_AUTH_UNAVAILABLE"
        assert raised.value.cause == "invalid_body"
        assert raised.value.request_id == captured[0]["request_id"]

    def test_allye_api_missing_credentials_is_pre_send_auth_unavailable(self):
        client = AllyeApiClient("http://127.0.0.1:1", None)
        with request_scope(_delegated_principal()):
            with pytest.raises(McpHttpError) as raised:
                client.list_tasks()
        error = raised.value
        assert error.code == "MCP_AUTH_UNAVAILABLE"
        assert error.cause == "credentials_missing"
        assert error.reached_api is False
        assert error.request_id

    def test_allye_api_token_endpoint_failure_is_pre_send_and_gets_request_id(self):
        class Failing:
            def get_token(self):
                raise McpHttpError(503, "MCP_AUTH_UNAVAILABLE", "token endpoint down")

            def invalidate(self):
                pass

        with _api_server([(200, {"data": {}}, "application/json")]) as (
            base_url,
            captured,
        ):
            client = AllyeApiClient(base_url, None, service_credentials=Failing())
            with request_scope(_delegated_principal()):
                with pytest.raises(McpHttpError) as raised:
                    client.list_tasks()
        assert captured == []
        assert raised.value.code == "MCP_AUTH_UNAVAILABLE"
        assert raised.value.reached_api is False
        assert raised.value.request_id


class TestAllyeApiTokenEndpointRequestId:
    @staticmethod
    def _token_failure_client(token_url, api_url):
        from allye_mcp.infrastructure.auth.oauth_client_credentials import (
            OAuthClientCredentials,
        )

        credentials = OAuthClientCredentials(
            token_url=token_url,
            client_id="allye-mcp-internal",
            client_secret="service-secret",
            resource="https://api.allye.app/internal/mcp",
        )
        return AllyeApiClient(api_url, None, service_credentials=credentials)

    @pytest.mark.parametrize("via", ["business", "check_grant"])
    def test_allye_api_token_failure_body_id_matches_token_endpoint_log(
        self, log_sink, via
    ):
        from tests.unit.auth.test_client_credentials import token_server

        with token_server([(503, {"error": "temporarily_unavailable"})]) as (
            token_url,
            token_captured,
        ):
            with _api_server([(200, {"data": {}}, "application/json")]) as (
                api_base,
                api_captured,
            ):
                client = self._token_failure_client(token_url, api_base)
                with request_scope(_delegated_principal()):
                    with pytest.raises(McpHttpError) as raised:
                        if via == "business":
                            client.list_tasks()
                        else:
                            client.check_grant("grant-a", "https://mcp.allye.app/mcp")

        assert api_captured == []
        [record] = log_sink.errors()
        assert record.site == "token_endpoint"
        assert raised.value.code == "MCP_AUTH_UNAVAILABLE"
        assert raised.value.reached_api is False
        assert raised.value.request_id == record.request_id
        assert raised.value.request_id == token_captured[0]["request_id"]

    def test_allye_api_5xx_with_service_unauthorized_code_is_api_unavailable(self):
        body = _boundary(502, "MCP_SERVICE_UNAUTHORIZED")
        with _api_server([body]) as (base_url, _c):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(McpHttpError) as raised:
                    client.list_tasks()
        assert raised.value.code == "ALLYE_API_UNAVAILABLE"
        assert raised.value.cause == "api_5xx"


# -------------------------------------------------------------------
# ALY-39.1: memory_get / memory_list client contract (AC-01, AC-02)
# -------------------------------------------------------------------


class TestMemoryReadClient:
    @pytest.mark.parametrize("raw", ["../x", "a?b", "a#b", "a%2fb"])
    def test_get_memory_url_encodes_the_id_segment(self, raw):
        from urllib.parse import quote, urlsplit

        client = _make_client()
        mock_req = _mock_http_on(client, _make_response(json_data={"id": raw}))

        client.get_memory(raw)

        url = urlsplit(mock_req.call_args.kwargs["url"])
        assert url.path == "/api/memories/" + quote(raw, safe="")
        assert url.query == ""
        assert url.fragment == ""

    def test_get_memory_404_relays_the_api_message(self):
        client = _make_client()
        resp = _make_response(
            status_code=404,
            ok=False,
            json_data={"statusCode": 404, "message": "Memory not found"},
        )
        _mock_http_on(client, resp)

        with pytest.raises(AllyeApiError, match="Memory not found") as raised:
            client.get_memory("33333333-3333-4333-8333-333333333333")
        assert raised.value.status_code == 404

    def test_list_memories_sends_allowlisted_filters_and_team_header(self):
        client = _make_client()
        mock_req = _mock_http_on(client, _make_response(json_data={"memories": []}))

        client.list_memories(
            limit=50,
            offset=10,
            query="auth",
            tags=["a", "b"],
            include_team=True,
            team_id="11111111-1111-4111-8111-111111111111",
        )

        kwargs = mock_req.call_args.kwargs
        params = kwargs["params"]
        assert params["limit"] == 50
        assert params["offset"] == 10
        assert params["query"] == "auth"
        assert params["tags"] == "a,b"
        assert params["include_team"] == "true"
        headers = kwargs.get("headers") or {}
        assert headers.get("X-Team-Id") == "11111111-1111-4111-8111-111111111111"

    def test_list_memories_without_team_sends_no_team_header(self):
        client = _make_client()
        mock_req = _mock_http_on(client, _make_response(json_data={"memories": []}))

        client.list_memories(limit=5)

        headers = mock_req.call_args.kwargs.get("headers") or {}
        assert "X-Team-Id" not in headers

    @pytest.mark.parametrize("key", ["sort", "orphans", "teamId", "x"])
    def test_list_memories_rejects_unknown_filter_before_any_request(self, key):
        client = _make_client()
        mock_req = _mock_http_on(client, _make_response(json_data={"memories": []}))

        with pytest.raises(ValueError, match=key):
            client.list_memories(**{key: "v"})
        mock_req.assert_not_called()


class TestConfiguredTimeoutReachesSession:
    @pytest.mark.parametrize("timeout", [30.0, 60.0])
    def test_save_memory_passes_configured_timeout_to_session(self, timeout):
        client = _make_client(timeout=timeout)
        mock_req = _mock_http_on(
            client, _make_response(json_data={"memoryId": "m1", "action": "created"})
        )
        client.save_memory({"content": "c"}, team_id="team-1")
        assert mock_req.call_args.kwargs["timeout"] == timeout


# -------------------------------------------------------------------
# Todos v2 client (ALY-146.1): per-user, team-free, allow-listed routes
# -------------------------------------------------------------------

_TODO_ID = "6f1d2c1e-8a39-4a0e-9d57-3b1f6f0a7c11"
_TODO_NEIGHBOUR = "b2c4d6e8-1111-4222-8333-944455566677"
_TODO_ITEM = "a1b2c3d4-0000-4000-8000-000000000002"
_TODO_TEAM = "11111111-1111-4111-8111-111111111111"
_ROUTES_FIXTURE = (
    Path(__file__).resolve().parents[1] / "fixtures" / "mcp-delegation-routes.json"
)


def _todo_calls(client):
    """Every todo client call, each passing a team_id where it is accepted."""

    t = {"team_id": _TODO_TEAM}
    return [
        lambda: client.create_todo_item(
            {"title": "x", "scheduledFor": "2026-10-18", "specKey": "ALY-1"}, **t
        ),
        lambda: client.list_todo_items(spec="ALY-1", status="pending", **t),
        lambda: client.get_todo_item(_TODO_ID, return_content=True, **t),
        lambda: client.update_todo_item(_TODO_ID, {"scheduledFor": None}, **t),
        lambda: client.delete_todo_item(_TODO_ID, **t),
        lambda: client.update_todo_item_status(_TODO_ID, {"status": "pending"}, **t),
        lambda: client.update_todo_item_priority(_TODO_ID, {"priority": "low"}, **t),
        lambda: client.get_todo_stats(**t),
        lambda: client.get_todo_categories(**t),
        lambda: client.get_todo_tags(**t),
        lambda: client.search_todo_items(query="ab", **t),
        lambda: client.list_todo_overdue(**t),
        lambda: client.list_todo_upcoming(days=3, **t),
        lambda: client.get_todo_buckets(today="2026-10-18", utc_offset=-180),
        lambda: client.list_todo_view("today", today="2026-10-18", limit=5),
        lambda: client.move_todo_item(_TODO_ID, after_id=_TODO_NEIGHBOUR),
        lambda: client.add_todo_checklist_item(_TODO_ID, text="step"),
        lambda: client.update_todo_checklist_item(_TODO_ID, _TODO_ITEM, done=True),
        lambda: client.remove_todo_checklist_item(_TODO_ID, _TODO_ITEM),
    ]


class TestTodoClientV2:
    def _client(self):
        client = _make_client()
        mock_req = _mock_http_on(client, _make_response(json_data={"data": {}}))
        return client, mock_req

    def test_todo_calls_send_no_team_header_over_stdio_default_headers(self):
        client = _make_client()
        # A session team that leaked into the default headers is dropped.
        client._http.default_headers = {"X-Team-Id": "session-team"}
        mock_req = _mock_http_on(client, _make_response(json_data={"data": {}}))

        for call in _todo_calls(client):
            call()
            headers = mock_req.call_args.kwargs["headers"]
            assert not any(name.lower() == "x-team-id" for name in headers)
        assert mock_req.call_count == len(_todo_calls(client))

    def test_todo_calls_send_no_team_header_over_http_injection(self):
        client = AllyeApiClient(
            "https://api.example.com",
            None,
            service_credentials=RotatingServiceCredentials(),
        )
        mock_req = _mock_http_on(client, _make_response(json_data={"data": {}}))

        with request_scope(_delegated_principal()):
            for call in _todo_calls(client):
                call()
                headers = mock_req.call_args.kwargs["headers"]
                assert not any(name.lower() == "x-team-id" for name in headers)
                assert headers["X-Allye-Grant-Id"] == "grant-a"

    def test_non_todo_call_still_sends_its_team_header(self):
        client, mock_req = self._client()
        client._http.default_headers = {"X-Team-Id": "session-team"}

        client.get_preferences(team_id="team-123")

        assert mock_req.call_args.kwargs["headers"]["X-Team-Id"] == "team-123"

    def test_fixture_does_not_delegate_the_checklist_item_move(self):
        routes = json.loads(_ROUTES_FIXTURE.read_text())["routes"]
        paths = [row.split(" ", 1)[1] for row in routes]
        assert not any(p.endswith("/move") and "checklist" in p for p in paths)
        assert "/api/todo-items/:id/move" in paths

    def test_buckets_send_today_and_utc_offset(self):
        client, mock_req = self._client()
        client.get_todo_buckets(today="2026-10-18", utc_offset=-180)
        kwargs = mock_req.call_args.kwargs
        assert kwargs["url"].endswith("/api/todo-items/views")
        assert kwargs["params"] == {"today": "2026-10-18", "utc_offset": -180}

    def test_buckets_omit_utc_offset_when_absent(self):
        client, mock_req = self._client()
        client.get_todo_buckets(today="2026-10-18")
        assert mock_req.call_args.kwargs["params"] == {"today": "2026-10-18"}

    def test_view_page_sends_only_given_filters(self):
        client, mock_req = self._client()
        client.list_todo_view(
            "logbook",
            today="2026-10-18",
            limit=10,
            cursor="c1",
            sort="manual",
            q="ab",
            priority="high",
            tag="work",
            category="home",
            spec="ALY-1",
        )
        kwargs = mock_req.call_args.kwargs
        assert kwargs["url"].endswith("/api/todo-items/views/logbook")
        assert kwargs["params"] == {
            "today": "2026-10-18",
            "limit": 10,
            "cursor": "c1",
            "sort": "manual",
            "q": "ab",
            "priority": "high",
            "tag": "work",
            "category": "home",
            "spec": "ALY-1",
        }
        client.list_todo_view("today", today="2026-10-18")
        assert mock_req.call_args.kwargs["params"] == {"today": "2026-10-18"}

    def test_view_bucket_and_ids_are_url_quoted(self):
        client, mock_req = self._client()
        client.list_todo_view("a/../b", today="2026-10-18")
        assert "/views/a%2F..%2Fb" in mock_req.call_args.kwargs["url"]
        client.add_todo_checklist_item("x/y", text="t")
        assert "/api/todo-items/x%2Fy/checklist" in mock_req.call_args.kwargs["url"]

    @pytest.mark.parametrize(
        "kwargs",
        [
            {"limit": True},
            {"limit": "5"},
            {"q": 5},
            {"cursor": ["a"]},
            {"sort": {"a": 1}},
        ],
    )
    def test_view_rejects_non_scalar_query_shapes(self, kwargs):
        client, mock_req = self._client()
        with pytest.raises(ValueError):
            client.list_todo_view("today", today="2026-10-18", **kwargs)
        mock_req.assert_not_called()

    def test_buckets_reject_bad_shapes(self):
        client, mock_req = self._client()
        with pytest.raises(ValueError):
            client.get_todo_buckets(today=20261018)
        with pytest.raises(ValueError):
            client.get_todo_buckets(today="2026-10-18", utc_offset="60")
        with pytest.raises(ValueError):
            client.get_todo_buckets(today="2026-10-18", utc_offset=True)
        mock_req.assert_not_called()

    def test_move_sends_neighbours_in_the_body(self):
        client, mock_req = self._client()
        client.move_todo_item(_TODO_ID, before_id="b", after_id="a")
        kwargs = mock_req.call_args.kwargs
        assert kwargs["method"] == "POST"
        assert kwargs["url"].endswith(f"/api/todo-items/{_TODO_ID}/move")
        assert kwargs["json"] == {"beforeId": "b", "afterId": "a"}
        client.move_todo_item(_TODO_ID, after_id="a")
        assert mock_req.call_args.kwargs["json"] == {"afterId": "a"}

    def test_move_rejects_non_string_neighbours(self):
        client, mock_req = self._client()
        with pytest.raises(ValueError):
            client.move_todo_item(_TODO_ID, after_id=5)
        mock_req.assert_not_called()

    def test_checklist_add_update_bodies(self):
        client, mock_req = self._client()
        client.add_todo_checklist_item(_TODO_ID, text="step")
        kwargs = mock_req.call_args.kwargs
        assert kwargs["method"] == "POST"
        assert kwargs["json"] == {"text": "step"}
        client.update_todo_checklist_item(_TODO_ID, _TODO_ITEM, text="b")
        assert mock_req.call_args.kwargs["json"] == {"text": "b"}
        client.update_todo_checklist_item(_TODO_ID, _TODO_ITEM, done=False)
        assert mock_req.call_args.kwargs["json"] == {"done": False}
        with pytest.raises(ValueError):
            client.update_todo_checklist_item(_TODO_ID, _TODO_ITEM, done="yes")
        with pytest.raises(ValueError):
            client.add_todo_checklist_item(_TODO_ID, text=3)

    def test_checklist_remove_accepts_204_without_body(self):
        client = _make_client()
        resp = _make_response(status_code=204)
        resp.json.side_effect = ValueError("no body")
        mock_req = _mock_http_on(client, resp)

        assert client.remove_todo_checklist_item(_TODO_ID, _TODO_ITEM) is None
        assert mock_req.call_args.kwargs["method"] == "DELETE"

    def test_list_passes_the_spec_filter_and_scheduling_bodies_through(self):
        client, mock_req = self._client()
        client.list_todo_items(spec="ALY-1")
        assert mock_req.call_args.kwargs["params"] == {"spec": "ALY-1"}
        body = {"title": "x", "scheduledFor": "2026-10-18", "specKey": "ALY-1"}
        client.create_todo_item(body)
        assert mock_req.call_args.kwargs["json"] == body


class TestStartHookPairing:
    """POST /api/hook-pairings (ALY-194 D-04, D-34)."""

    CHALLENGE = "a" * 64
    PAIRED = {
        "pairingCode": "alyp_" + "b" * 32,
        "expiresAt": "2026-10-23T12:00:00.000Z",
        "email": "dev@example.com",
        "tenantName": "Acme",
        "deviceName": "laptop",
    }

    def setup_method(self):
        _session_store.clear()

    def teardown_method(self):
        _session_store.clear()

    def _call(self, responses):
        with _api_server(responses) as (base_url, captured):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                try:
                    result = client.start_hook_pairing(
                        self.CHALLENGE, "laptop", "claude-code"
                    )
                    return result, None, captured
                except (AllyeApiError, McpHttpError) as exc:
                    return None, exc, captured

    def test_posts_the_camel_case_body_once_without_a_team(self):
        result, error, captured = self._call(
            [(201, {"data": self.PAIRED}, "application/json")]
        )
        assert error is None
        assert result == self.PAIRED
        assert len(captured) == 1
        assert captured[0]["path"] == "/api/hook-pairings"
        assert captured[0]["team"] is None
        assert captured[0]["body"] == {
            "challenge": self.CHALLENGE,
            "deviceName": "laptop",
            "clientKind": "claude-code",
        }

    def test_mcp_only_403_stays_an_api_error_with_its_message(self):
        body = {
            "error": {
                "statusCode": 403,
                "message": {
                    "code": "HOOK_PAIRING_MCP_ONLY",
                    "message": "Pairing needs the OAuth MCP connection.",
                },
            }
        }
        _, error, captured = self._call([(403, body, "application/json")])
        assert isinstance(error, AllyeApiError)
        assert not isinstance(error, McpHttpError)
        assert error.status_code == 403
        assert error.code == "HOOK_PAIRING_MCP_ONLY"
        assert error.api_message == "Pairing needs the OAuth MCP connection."
        assert len(captured) == 1

    def test_429_without_a_code_is_one_api_error_and_one_call(self):
        _, error, captured = self._call(
            [(429, {"message": "ThrottlerException"}, "application/json")]
        )
        assert isinstance(error, AllyeApiError)
        assert error.status_code == 429
        assert len(captured) == 1


# -------------------------------------------------------------------
# Delegation allowlist drift (ALY-98.6, AC-09, D-02)
#
# tests/fixtures/mcp-delegation-routes.json is generated by allye-api
# (src/test/fixtures/mcp-delegation-routes.json) and copied here by hand by
# whoever changes the allowlist. `api_commit` is the API base sha, informational.
# Every public AllyeApiClient method is called with a mocked session and the
# emitted METHOD + path must be in the allowlist.
# -------------------------------------------------------------------

# Public client methods whose route is deliberately not in the delegation
# allowlist, with the reason. Anything else that is missing fails the test.
_NOT_DELEGATED = {
    "get_health": "GET /health is the unauthenticated liveness probe, not a delegated route",
    "check_grant": "POST /api/internal/mcp/grants/check is the internal route "
    "protected by the MCP service token (McpServiceGuard), not a user delegation",
}

_PLACEHOLDER = "phx"
_INT_PLACEHOLDER = 7654321


def _normalize_route(method, path):
    """`{id}`, `:id` and the test placeholders all become `:p`."""
    import re

    path = re.sub(r"\{[^/}]+\}", ":p", path)
    path = re.sub(r":[A-Za-z_][A-Za-z0-9_]*", ":p", path)
    path = path.replace(_PLACEHOLDER, ":p").replace(str(_INT_PLACEHOLDER), ":p")
    return f"{method.upper()} {path}"


def _load_allowlist():
    rows = json.loads(_ROUTES_FIXTURE.read_text())["routes"]
    return {_normalize_route(*row.split(" ", 1)) for row in rows}


def _placeholder_arguments(function):
    import inspect
    import typing

    hints = typing.get_type_hints(function)
    positional, keyword = [], {}
    for parameter in inspect.signature(function).parameters.values():
        if parameter.name == "self" or parameter.default is not parameter.empty:
            continue
        if parameter.kind in (parameter.VAR_POSITIONAL, parameter.VAR_KEYWORD):
            continue
        hint = str(hints.get(parameter.name))
        if hint == "<class 'int'>":
            value = _INT_PLACEHOLDER
        elif hint == "<class 'bool'>":
            value = False
        elif "List[typing.Mapping" in hint:
            value = [{}]
        elif "List[str]" in hint:
            value = [_PLACEHOLDER]
        elif "Mapping" in hint:
            value = {}
        else:
            value = _PLACEHOLDER
        if parameter.kind is parameter.KEYWORD_ONLY:
            keyword[parameter.name] = value
        else:
            positional.append(value)
    return positional, keyword


def _emitted_routes():
    """Call every public client method; return (emitted rows, per-method rows)."""
    import inspect
    from urllib.parse import urlsplit

    client = _make_client()
    mock_req = _mock_http_on(client, _make_response(json_data={"data": {}}))
    per_method = {}
    for name, function in inspect.getmembers(AllyeApiClient, inspect.isfunction):
        if name.startswith("_"):
            continue
        mock_req.reset_mock()
        positional, keyword = _placeholder_arguments(function)
        variants = [(positional, keyword)]
        if name == "list_epics":
            variants = [([], {"project_id": _PLACEHOLDER})]
        elif name == "transition_spec":
            variants = [
                ([_PLACEHOLDER, t], {})
                for t in sorted(AllyeApiClient._SPEC_TRANSITIONS)
            ]
        elif name == "transition_task":
            variants = [
                ([_PLACEHOLDER, t], {})
                for t in sorted(AllyeApiClient._TASK_TRANSITIONS)
            ]
        for args, kwargs in variants:
            try:
                getattr(client, name)(*args, **kwargs)
            except (ValueError, AllyeApiError, McpHttpError):
                pass
        per_method[name] = {
            _normalize_route(call.kwargs["method"], urlsplit(call.kwargs["url"]).path)
            for call in mock_req.call_args_list
        }
    return per_method


class TestDelegationAllowlistDrift:
    def test_ac09_every_emitted_route_is_in_the_allowlist(self):
        allowlist = _load_allowlist()
        per_method = _emitted_routes()

        missing = {
            name: sorted(rows - allowlist)
            for name, rows in per_method.items()
            if name not in _NOT_DELEGATED and rows - allowlist
        }
        assert missing == {}

    def test_ac09_every_public_method_emits_a_route_or_is_exempt(self):
        silent = [
            name
            for name, rows in _emitted_routes().items()
            if not rows and name not in _NOT_DELEGATED
        ]
        assert silent == []

    def test_ac09_exemptions_are_real_and_really_not_delegated(self):
        allowlist = _load_allowlist()
        per_method = _emitted_routes()
        for name, reason in _NOT_DELEGATED.items():
            assert reason
            assert name in per_method
            assert not (per_method[name] & allowlist)

    def test_ac09_a_route_missing_from_the_allowlist_is_detected(self):
        allowlist = _load_allowlist()
        per_method = _emitted_routes()
        victim = sorted(per_method["get_todo_stats"])[0]
        shrunk = allowlist - {victim}
        assert victim in allowlist
        assert per_method["get_todo_stats"] - shrunk == {victim}

    def test_ac09_fixture_is_sorted_unique_and_records_the_api_commit(self):
        data = json.loads(_ROUTES_FIXTURE.read_text())
        assert data["api_commit"]
        assert data["routes"] == sorted(set(data["routes"]))
        assert len(_load_allowlist()) > 100
        assert len(_emitted_routes()) > 100
