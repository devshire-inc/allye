# SPDX-License-Identifier: Elastic-2.0
"""Multi-request session tests for the active-team selection (TEMA-2137).

These exercise the real HTTP request sequence — every "request" binds a
session exactly like ``HttpTransport._handle_mcp`` does (bind → handle →
clear) — so a ``team_switch`` made in one request must still be visible to
the next one.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List

import pytest

from allye_mcp.application.tools._projects_errors import explain_projects_error
from allye_mcp.domain.user_config import DEPRECATION_WARNING
from allye_mcp.infrastructure.allye_api.client import AllyeApiClient, AllyeApiError
from allye_mcp.infrastructure.config import Settings
from allye_mcp.infrastructure.context import AppContext
from allye_mcp.infrastructure.request_context import (
    McpPrincipal,
    _session_store,
    request_scope,
)
from allye_mcp.interface.mcp_server import build_server
from tests.unit.test_infra_client import (
    RotatingServiceCredentials,
    _api_server,
    _delegated_principal,
)

TEAMS = [
    {"id": "team-dev", "name": "Development", "prefix": "TEMA"},
    {"id": "team-shop", "name": "ShopApp", "prefix": "SHOP"},
]

USER_ID = "user-1"
PRINCIPAL = McpPrincipal(
    issuer="https://api.allye.app/oauth/v2",
    user_id=USER_ID,
    tenant_id="tenant-1",
    client_id="client-1",
    resource="https://mcp.allye.app/mcp",
    grant_id="grant-1",
    scopes=("mcp:tools",),
    expires_at=2_000_000_000,
)


class FakeTeamApi:
    """In-memory fake covering the profile + project calls used here."""

    def __init__(self) -> None:
        self.default_headers: Dict[str, str] = {}
        self.calls: List[tuple] = []
        # ALY-16 (D-02): the per-tenant default team lives on the API.
        self.default_team: Dict[str, Any] | None = None

    def get_default_team(self) -> Dict[str, Any] | None:
        self.calls.append(("get_default_team",))
        return dict(self.default_team) if self.default_team else None

    def set_default_team(self, team_id: str | None) -> Dict[str, Any] | None:
        self.calls.append(("set_default_team", team_id))
        self.default_team = next((t for t in TEAMS if t["id"] == team_id), None)
        return self.get_default_team()

    def get_profile(self) -> Dict[str, Any]:
        return {
            "user": {"id": USER_ID, "name": "Bento"},
            "tenant": {"id": "tenant-1", "name": "Acme Dev"},
            "teams": TEAMS,
        }

    def list_projects(self, *, team_id: str | None = None, **filters: Any):
        self.calls.append(("list_projects", team_id, filters))
        return [{"id": "p1", "key": "ALY", "name": "Allye"}]


@pytest.fixture()
def http_server():
    """A server plus a ``request()`` helper that binds a session per call."""
    _session_store.clear()

    api = FakeTeamApi()
    context = AppContext(
        settings=Settings(),
        logger=logging.getLogger("test"),
        api_client=api,
    )
    server = build_server(context)

    async def request(payload: Dict[str, Any]) -> Dict[str, Any]:
        with request_scope(PRINCIPAL):
            return await server.handle(payload)

    yield server, api, request

    _session_store.clear()


def _call(name: str, arguments: Dict[str, Any], request_id: int = 1) -> Dict[str, Any]:
    return {
        "method": "tools/call",
        "id": request_id,
        "params": {"name": name, "arguments": arguments},
    }


def _text(response: Dict[str, Any]) -> str:
    return response["result"]["content"][0]["text"]


class TestTeamSwitchSurvivesReinitialize:
    """A re-`initialize` must not discard an explicit team_switch."""

    async def test_project_list_works_after_switch_and_reinitialize(self, http_server):
        _server, api, request = http_server

        await request({"method": "initialize", "id": 1})
        await request(
            _call("team", {"action": "team_switch", "team_query": "Development"}, 2)
        )
        # A stateless gateway (Hermes/Telegram) re-initializes per connection.
        await request({"method": "initialize", "id": 3})

        resp = await request(_call("projects", {"action": "project_list"}, 4))

        assert resp["result"].get("isError") is not True
        assert "Team selection required" not in _text(resp)
        list_calls = [c for c in api.calls if c[0] == "list_projects"]
        # Retargeted (ALY-16 D-12): a switch/default never filters project_list.
        assert list_calls and list_calls[-1][1] is None

    # Retargeted (ALY-16 BR-05/AC-07): team_switch is an alias of
    # team_set_default. It writes the API default (no session team), and a re-initialize keeps it because it lives on the API. How
    # initialize itself reports the default belongs to ALY-16.5.
    async def test_switch_sets_the_api_default_across_reinitialize(self, http_server):
        _server, api, request = http_server

        await request({"method": "initialize", "id": 1})
        resp = await request(
            _call("team", {"action": "team_switch", "team_query": "Development"}, 2)
        )
        assert _text(resp).startswith("Deprecated: `team_switch`")
        await request({"method": "initialize", "id": 3})

        resp = await request(_call("team", {"action": "team_current"}, 4))
        assert "Default team: **Development** [TEMA] (`team-dev`)" in _text(resp)
        assert ("set_default_team", "team-dev") in api.calls

    # Retargeted (ALY-16 AC-08): a switch creates no session team; team_current
    # reads the API default team.
    async def test_switch_creates_no_session_team(self, http_server):
        _server, api, request = http_server

        await request({"method": "initialize", "id": 1})
        await request(
            _call("team", {"action": "team_switch", "team_query": "ShopApp"}, 2)
        )
        await request({"method": "initialize", "id": 3})

        resp = await request(_call("team", {"action": "team_current"}, 4))
        assert "Default team: **ShopApp** [SHOP] (`team-shop`)" in _text(resp)
        assert "No active team set" not in _text(resp)
        assert all(
            not hasattr(state, "active_team_id") for state in _session_store.values()
        )

    async def test_multi_team_user_still_starts_with_no_active_team(self, http_server):
        """Without an explicit switch, a multi-team user gets no default."""
        _server, api, request = http_server

        resp = await request({"method": "initialize", "id": 1})
        # Retargeted (ALY-16 AC-11): no "Active Team" line; the API default
        # team is shown, here none.
        instructions = resp["result"]["instructions"]
        assert "**Default team**: none" in instructions
        assert "Active Team" not in instructions
        assert "team_switch" not in instructions

        # Retargeted (ALY-16 AC-05): project_list needs no team selection and
        # lists every team's projects.
        resp = await request(_call("projects", {"action": "project_list"}, 2))
        assert resp["result"].get("isError") is not True
        assert "Team selection required" not in _text(resp)
        assert [c[1] for c in api.calls if c[0] == "list_projects"] == [None]

    async def test_stale_selection_is_dropped_when_user_leaves_the_team(
        self, http_server, monkeypatch
    ):
        """A team the user no longer belongs to must not stay active."""
        _server, api, request = http_server

        await request({"method": "initialize", "id": 1})
        await request(
            _call("team", {"action": "team_switch", "team_query": "Development"}, 2)
        )

        remaining = [TEAMS[1]]
        monkeypatch.setattr(
            api,
            "get_profile",
            lambda: {
                "user": {"id": USER_ID, "name": "Bento"},
                "tenant": {"id": "tenant-1", "name": "Acme Dev"},
                "teams": remaining + [{"id": "team-x", "name": "Other"}],
            },
        )
        # The API drops a default that is no longer a membership (ALY-16
        # edge case: it returns null).
        api.default_team = None
        resp = await request({"method": "initialize", "id": 3})
        # Retargeted (ALY-16 AC-11): the stale team is not shown as default.
        instructions = resp["result"]["instructions"]
        assert "**Default team**: none" in instructions
        assert "Development" not in instructions
        assert "Active Team" not in instructions


class TestProjectListNeverScopedToADefault:
    """Retargeted (ALY-16 D-12): project_list filters only by explicit team_id."""

    async def test_project_list_sends_no_team_after_a_switch(self, http_server):
        _server, api, request = http_server

        await request({"method": "initialize", "id": 1})
        await request(
            _call("team", {"action": "team_switch", "team_query": "Development"}, 2)
        )
        await request(_call("projects", {"action": "project_list"}, 3))

        list_calls = [c for c in api.calls if c[0] == "list_projects"]
        assert list_calls, "project_list did not reach the API client"
        assert list_calls[-1][1] is None


class TestStdioModeUnaffected:
    """STDIO mode has no session — selection lives on the AppContext."""

    async def test_switch_persists_without_a_session(self):
        _session_store.clear()

        api = FakeTeamApi()
        context = AppContext(
            settings=Settings(),
            logger=logging.getLogger("test"),
            api_client=api,
        )
        server = build_server(context)

        await server.handle({"method": "initialize", "id": 1})
        await server.handle(
            _call("team", {"action": "team_switch", "team_query": "Development"}, 2)
        )
        await server.handle({"method": "initialize", "id": 3})

        resp = await server.handle(_call("team", {"action": "team_current"}, 4))
        assert "Default team: **Development** [TEMA]" in _text(resp)


# ---- Migrated from test_team_preference.py (ALY-16.6) ----------------------
# Only the tests that still assert current behaviour: the API default team
# survives restarts (HTTP and STDIO), and the team-selection error lists teams.


def _principal(grant_id: str) -> McpPrincipal:
    return McpPrincipal(
        issuer=PRINCIPAL.issuer,
        user_id=USER_ID,
        tenant_id=PRINCIPAL.tenant_id,
        client_id=PRINCIPAL.client_id,
        resource=PRINCIPAL.resource,
        grant_id=grant_id,
        scopes=PRINCIPAL.scopes,
        expires_at=PRINCIPAL.expires_at,
    )


def _fresh_server(api: FakeTeamApi):
    context = AppContext(
        settings=Settings(), logger=logging.getLogger("test"), api_client=api
    )
    return build_server(context)


@pytest.fixture()
def clean_sessions():
    _session_store.clear()
    yield
    _session_store.clear()


async def _req(server, grant: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    with request_scope(_principal(grant)):
        return await server.handle(payload)


@pytest.mark.usefixtures("clean_sessions")
class TestDefaultTeamSurvivesRestartAndReconnect:
    async def test_new_grant_lists_projects_without_a_team(self):
        api = FakeTeamApi()
        server = _fresh_server(api)
        await _req(
            server,
            "grant-1",
            _call("team", {"action": "team_switch", "team_query": "Development"}),
        )

        # New connection = new OAuth grant = new session, no initialize.
        resp = await _req(
            server, "grant-2", _call("projects", {"action": "project_list"})
        )

        assert resp["result"].get("isError") is not True
        assert "Team selection required" not in _text(resp)
        assert [c[1] for c in api.calls if c[0] == "list_projects"] == [None]

    async def test_survives_a_server_restart(self):
        api = FakeTeamApi()
        api.default_team = dict(TEAMS[1])
        server = _fresh_server(api)  # fresh process, empty session store

        resp = await _req(server, "grant-9", _call("team", {"action": "team_current"}))
        assert "Default team: **ShopApp** [SHOP]" in _text(resp)

    async def test_stdio_restart_reads_the_api_default(self):
        api = FakeTeamApi()
        api.default_team = dict(TEAMS[0])
        server = _fresh_server(api)  # no request scope = STDIO

        resp = await server.handle(_call("team", {"action": "team_current"}))
        assert "Default team: **Development** [TEMA]" in _text(resp)


@pytest.mark.usefixtures("clean_sessions")
class TestSessionLoadsNoDocuments:
    """[AC-01]/[AC-03]: the fake API has no document methods at all, so any
    document request would raise."""

    async def test_initialize_shows_the_api_default_and_no_documents(self):
        api = FakeTeamApi()
        api.default_team = dict(TEAMS[0])
        server = _fresh_server(api)

        resp = await _req(server, "grant-1", {"method": "initialize", "id": 1})
        instructions = resp["result"]["instructions"]

        assert "**Default team**: Development [TEMA] (`team-dev`)" in instructions
        assert "Active Team" not in instructions
        assert "document" not in instructions.lower()

    async def test_tool_calls_make_no_document_request(self):
        api = FakeTeamApi()
        server = _fresh_server(api)
        for i in range(3):
            await _req(server, "grant-1", _call("team", {"action": "team_list"}, i))

        assert not any("document" in c[0] for c in api.calls)

    async def test_user_config_answers_with_the_warning_and_no_api_call(self):
        api = FakeTeamApi()
        server = _fresh_server(api)

        resp = await _req(server, "grant-1", _call("user_config", {"action": "list"}))

        assert DEPRECATION_WARNING in _text(resp)
        assert api.calls == []


class TestTeamSelectionRequiredMessage:
    def test_lists_the_teams_and_points_to_team_set_default(self):
        exc = AllyeApiError(
            "HTTP 422 calling /api/projects: Select the team",
            status_code=422,
            code="TEAM_SELECTION_REQUIRED",
            api_message="Select the team that owns the project.",
            details={"teams": TEAMS},
        )
        message = explain_projects_error(exc, action="project_create")

        # Retargeted (ALY-16.6): single "<name> [<prefix>] (<id>)" team format.
        assert "Development [TEMA] (team-dev)" in message
        assert "ShopApp [SHOP] (team-shop)" in message
        assert 'team.team_set_default team_query="<name>"' in message
        assert "or pass team_id on this call" in message
        assert "team_switch" not in message

    def test_falls_back_to_the_cached_teams(self):
        exc = AllyeApiError(
            "HTTP 422 calling /api/projects: You belong to multiple teams.",
            status_code=422,
            code="TEAM_SELECTION_REQUIRED",
            api_message="You belong to multiple teams.",
        )
        message = explain_projects_error(exc, action="project_create", teams=TEAMS)

        # Retargeted (ALY-16.6): single "<name> [<prefix>] (<id>)" team format.
        assert "Development [TEMA] (team-dev)" in message
        assert 'team.team_set_default team_query="<name>"' in message

    def test_client_keeps_the_top_level_team_list(self):
        """The team-required interceptor sends ``teams`` beside ``code``."""
        body = {
            "error": {
                "statusCode": 422,
                "message": {
                    "code": "TEAM_SELECTION_REQUIRED",
                    "message": "You belong to multiple teams.",
                    "teams": TEAMS,
                },
            }
        }
        with _api_server([(422, body, "application/json")]) as (base_url, _):
            client = AllyeApiClient(
                base_url, None, service_credentials=RotatingServiceCredentials()
            )
            with request_scope(_delegated_principal()):
                with pytest.raises(AllyeApiError) as raised:
                    client.list_tasks()

        assert raised.value.code == "TEAM_SELECTION_REQUIRED"
        assert raised.value.details["teams"] == TEAMS
