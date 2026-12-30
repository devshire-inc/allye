# SPDX-License-Identifier: Elastic-2.0
"""Tests for immutable principals and per-operation context snapshots."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from dataclasses import FrozenInstanceError
from threading import Barrier

import pytest

import allye_mcp.infrastructure.request_context as request_context
from allye_mcp.infrastructure.request_context import (
    McpPrincipal,
    SessionState,
    _session_store,
    get_request_principal,
    get_request_user_teams,
    get_session_state,
    request_scope,
    set_request_user_teams,
)


def principal(grant_id="grant-a", *, issuer="https://api.allye.app/oauth/v2"):
    return McpPrincipal(
        issuer=issuer,
        user_id="user-1",
        tenant_id="tenant-1",
        client_id="client-1",
        resource="https://mcp.allye.app/mcp",
        grant_id=grant_id,
        scopes=("mcp:tools",),
        expires_at=2_000_000_000,
    )


@pytest.fixture(autouse=True)
def isolated_store():
    _session_store.clear()
    yield
    _session_store.clear()


def test_principal_is_frozen():
    value = principal()
    with pytest.raises(FrozenInstanceError):
        value.user_id = "attacker"


def test_scope_resets_all_context_variables_on_failure():
    with pytest.raises(RuntimeError):
        with request_scope(principal()):
            set_request_user_teams([{"id": "team-a"}])
            raise RuntimeError("failed operation")

    assert get_request_principal() is None
    assert get_request_user_teams() == []
    assert get_session_state() is None


def test_refresh_of_same_grant_preserves_memberships():
    with request_scope(principal("grant-a")):
        set_request_user_teams([{"id": "team-a"}])

    with request_scope(principal("grant-a")):
        assert get_request_user_teams() == [{"id": "team-a"}]


def test_different_grants_and_issuers_never_share_memberships():
    with request_scope(principal("grant-a")):
        set_request_user_teams([{"id": "team-a"}])

    with request_scope(principal("grant-b")):
        assert get_request_user_teams() == []
    with request_scope(principal("grant-a", issuer="https://other.invalid")):
        assert get_request_user_teams() == []


def test_there_is_no_session_or_request_team():
    """ALY-16 BR-01 (round 1): no session team state and no team channel."""
    state = SessionState()
    for name in (
        "active_team_id",
        "active_team_name",
        "team_explicit",
        "team_preference_checked",
    ):
        assert not hasattr(state, name)
    for name in (
        "call_team",
        "get_call_team_id",
        "get_request_team_id",
        "set_request_team_id",
        "get_request_team_name",
        "set_request_team_name",
        "get_request_team_explicit",
        "set_request_team_explicit",
    ):
        assert not hasattr(request_context, name)


def test_concurrent_grants_do_not_exchange_identity_or_memberships():
    barrier = Barrier(2)

    def observe(grant_id, team_id):
        with request_scope(principal(grant_id)):
            set_request_user_teams([{"id": team_id}])
            barrier.wait()
            return (get_request_principal().grant_id, get_request_user_teams())

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(observe, "grant-a", "team-a")
        second = pool.submit(observe, "grant-b", "team-b")

    assert first.result() == ("grant-a", [{"id": "team-a"}])
    assert second.result() == ("grant-b", [{"id": "team-b"}])
