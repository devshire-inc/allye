# SPDX-License-Identifier: Elastic-2.0
"""Python copy of the Pi extension's team gate predicate ([AC-17]).

Source: allye-plugin packages/allye-pi/src/index.ts
@ d70c0b8bb03aa0f38c2084c486cfc02ca77be496 (lines 74-114),
functions ``parseJsonBlock`` and ``inspectTeamSelection``.

The pre-spec-4 Pi extension calls ``initialize action=init
include_user_docs=true``, reads the FIRST ```json block of the text output
and gates the session when the user has more than one team and
``profile.team`` has no string ``id``. Keep this copy faithful to that
commit; spec 4 removes the gate and this fixture with it.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

_JSON_BLOCK = re.compile(r"```json\s*([\s\S]*?)\s*```")


@dataclass
class StartupContext:
    text: str
    team_selection_required: bool
    allye_unavailable: bool
    teams: List[Dict[str, str]] = field(default_factory=list)


def parse_json_block(text: str) -> Optional[Dict[str, Any]]:
    match = _JSON_BLOCK.search(text)
    if not match or not match.group(1):
        return None
    try:
        parsed = json.loads(match.group(1))
    except ValueError:
        return None
    # JS: ``parsed && typeof parsed === "object"``; only an object can carry
    # ``profile``, and an empty object is truthy in JS.
    return parsed if isinstance(parsed, dict) else None


def _unavailable(message: str) -> StartupContext:
    return StartupContext(
        text=message, team_selection_required=False, allye_unavailable=True
    )


def inspect_team_selection(init_text: str) -> StartupContext:
    payload = parse_json_block(init_text)
    profile = payload.get("profile") if isinstance(payload, dict) else None
    # JS truthiness: an empty object is truthy, so only the types matter.
    if not isinstance(profile, dict) or not isinstance(profile.get("teams"), list):
        return _unavailable(
            "Allye `initialize` returned a payload this extension could not "
            "interpret."
        )

    teams: List[Dict[str, str]] = []
    for team in profile["teams"]:
        if not isinstance(team, dict):
            continue
        if isinstance(team.get("id"), str) and isinstance(team.get("name"), str):
            entry = {"id": team["id"], "name": team["name"]}
            if isinstance(team.get("prefix"), str):
                entry["prefix"] = team["prefix"]
            teams.append(entry)

    active_team = profile.get("team")
    has_active_team = isinstance(active_team, dict) and isinstance(
        active_team.get("id"), str
    )
    team_selection_required = len(teams) > 1 and not has_active_team
    return StartupContext(
        text="<gate text>" if team_selection_required else "",
        team_selection_required=team_selection_required,
        allye_unavailable=False,
        teams=teams,
    )
