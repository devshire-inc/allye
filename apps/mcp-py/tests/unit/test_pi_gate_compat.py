# SPDX-License-Identifier: Elastic-2.0
"""[AC-17] / [BR-12]: the pre-spec-4 Pi gate does not fire on initialize.

The initialize tool's real text output is fed through a copy of the Pi
extension's ``inspectTeamSelection`` (tests/fixtures/pi_gate.py, source
commit recorded in its header).
"""

from __future__ import annotations

from allye_mcp.application.tools.initialize import InitializeTool
from tests.fixtures.pi_gate import inspect_team_selection

TEAMS = [
    {"id": "team-1", "name": "Development", "prefix": "TEMA", "role": "member"},
    {"id": "team-2", "name": "ShopApp", "prefix": "SHOP", "role": "member"},
]


async def _gate(make_context, api, teams, default):
    api.get_profile = lambda: {
        "user": {"id": "user-1", "name": "Usuário"},
        "tenant": {"id": "tenant-1", "name": "Allye"},
        "team": dict(teams[0]),
        "teams": [dict(t) for t in teams],
    }
    api.get_default_team = lambda: dict(default) if default else None
    context = make_context(api)
    result = await InitializeTool(context).execute(
        {"action": "init", "include_user_docs": True}, context
    )
    return inspect_team_selection(result["content"][0]["text"])


async def test_no_gate_for_a_single_team_user(make_context, fake_initialize_api):
    gate = await _gate(make_context, fake_initialize_api, TEAMS[:1], None)

    assert gate.allye_unavailable is False
    assert gate.team_selection_required is False
    assert gate.teams == [{"id": "team-1", "name": "Development", "prefix": "TEMA"}]


async def test_no_gate_for_a_multi_team_user_with_a_default(
    make_context, fake_initialize_api
):
    gate = await _gate(make_context, fake_initialize_api, TEAMS, TEAMS[1])

    assert gate.allye_unavailable is False
    assert gate.team_selection_required is False
    assert len(gate.teams) == 2


async def test_gate_still_fires_for_a_multi_team_user_without_a_default(
    make_context, fake_initialize_api
):
    """Documents why the gate still fires before spec 4 removes it."""
    gate = await _gate(make_context, fake_initialize_api, TEAMS, None)

    assert gate.allye_unavailable is False
    assert gate.team_selection_required is True
