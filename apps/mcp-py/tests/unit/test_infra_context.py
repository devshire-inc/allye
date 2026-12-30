# SPDX-License-Identifier: Elastic-2.0
"""Tests for STDIO state and HTTP operation snapshots in AppContext."""

import logging
from unittest.mock import MagicMock

import pytest

from allye_mcp.infrastructure.config import Settings
from allye_mcp.infrastructure.context import AppContext
from allye_mcp.infrastructure.request_context import (
    McpPrincipal,
    _session_store,
    get_session_state,
    request_scope,
)


def context(**overrides):
    return AppContext(
        settings=Settings(),
        logger=logging.getLogger("test"),
        api_client=overrides.get("api_client", MagicMock()),
        user_teams=overrides.get("user_teams"),
    )


def principal():
    return McpPrincipal(
        issuer="https://api.allye.app/oauth/v2",
        user_id="user-1",
        tenant_id="tenant-1",
        client_id="client-1",
        resource="https://mcp.allye.app/mcp",
        grant_id="grant-1",
        scopes=("mcp:tools",),
        expires_at=2_000_000_000,
    )


SESSION_TEAM_NAMES = (
    "active_team_id",
    "active_team_name",
    "team_explicit",
    "team_preference_checked",
    "set_active_team",
)


# Retargeted (ALY-16.6, AC-15): the deprecated session-team shims are gone;
# only the membership cache stays per instance (STDIO) / per grant (HTTP).
def test_context_has_no_session_team_and_teams_stay_instance_local():
    first = context(user_teams=[{"id": "team-a"}])
    second = context()

    for name in SESSION_TEAM_NAMES:
        assert not hasattr(first, name)
    assert first.user_teams == [{"id": "team-a"}]
    assert second.user_teams == []


@pytest.mark.parametrize("kwarg", ["active_team_id", "active_team_name"])
def test_context_rejects_the_removed_team_kwargs(kwarg):
    with pytest.raises(TypeError):
        AppContext(
            settings=Settings(),
            logger=logging.getLogger("test"),
            api_client=MagicMock(),
            **{kwarg: "team-a"},
        )


def test_http_memberships_persist_per_grant_and_no_team_is_stored():
    _session_store.clear()
    app = context(user_teams=[{"id": "stdio-team"}])
    value = principal()

    with request_scope(value):
        app.user_teams = [{"id": "team-a", "name": "Alpha"}]
        assert not hasattr(get_session_state(), "active_team_id")

    with request_scope(value):
        assert app.user_teams == [{"id": "team-a", "name": "Alpha"}]
        for name in SESSION_TEAM_NAMES:
            assert not hasattr(app, name)

    assert app.user_teams == [{"id": "stdio-team"}]
    _session_store.clear()
