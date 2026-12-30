# SPDX-License-Identifier: Elastic-2.0

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import TypedDict


class TeamRecord(TypedDict, total=False):
    id: str
    name: str
    prefix: str


def _format_team_list(teams: Sequence[Mapping[str, str]]) -> str:
    lines: list[str] = []
    for t in teams:
        name = t.get("name") or "?"
        tid = t.get("id") or "?"
        prefix = t.get("prefix") or ""
        suffix = f" [{prefix}]" if prefix else ""
        lines.append(f"  - {name}{suffix}: {tid}")
    return "\n".join(lines)


_NEXT_ACTION = "Next: retry with the exact team name, prefix or id from the list above."


def _shown(query: str) -> str:
    """Render user input safely: repr (no raw newlines), max 64 chars."""
    return repr(query)[:64]


def _norm(value: object) -> str:
    return str(value or "").strip().lower()


def match_team_by_name(
    query: str,
    teams: Sequence[Mapping[str, str]],
) -> Mapping[str, str]:
    """Select a team by exact id, exact name or exact prefix only.

    Names and prefixes compare case-insensitively after trimming. Anything
    else raises ``ValueError`` with "Did you mean" candidates and the full
    team list; a team is never picked by substring or name start.
    """
    if not teams:
        raise ValueError("No teams available. Call the `initialize` tool first.")

    raw = query.strip()
    wanted = raw.lower()
    if not raw:
        raise ValueError(
            "Missing team query: give the exact team name, prefix or id.\n\n"
            f"All teams:\n{_format_team_list(teams)}\n\n{_NEXT_ACTION}"
        )

    for t in teams:
        if raw and t.get("id") == raw:
            return t

    same_name = [t for t in teams if wanted and _norm(t.get("name")) == wanted]
    if len(same_name) == 1:
        return same_name[0]
    if len(same_name) > 1:
        raise ValueError(
            f"Ambiguous: {len(same_name)} teams are named {_shown(raw)}:\n"
            f"{_format_team_list(same_name)}\n\n"
            "Next: retry with the team prefix or id to pick one."
        )

    same_prefix = [t for t in teams if wanted and _norm(t.get("prefix")) == wanted]
    if len(same_prefix) == 1:
        return same_prefix[0]
    if len(same_prefix) > 1:
        raise ValueError(
            f"Ambiguous: {len(same_prefix)} teams have the prefix {_shown(raw)}:\n"
            f"{_format_team_list(same_prefix)}\n\n"
            "Next: retry with the team name or id to pick one."
        )

    starts = [
        t
        for t in teams
        if wanted
        and (
            _norm(t.get("name")).startswith(wanted)
            or _norm(t.get("prefix")).startswith(wanted)
        )
    ]
    contains = [
        t
        for t in teams
        if wanted
        and t not in starts
        and (wanted in _norm(t.get("name")) or wanted in _norm(t.get("prefix")))
    ]
    suggestions = starts + contains

    parts = [f"No team matches {_shown(raw)} exactly."]
    if suggestions:
        parts.append(f"Did you mean:\n{_format_team_list(suggestions)}")
    parts.append(f"All teams:\n{_format_team_list(teams)}")
    parts.append(_NEXT_ACTION)
    raise ValueError("\n\n".join(parts))


__all__ = ["match_team_by_name", "TeamRecord"]
