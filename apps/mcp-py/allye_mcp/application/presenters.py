# SPDX-License-Identifier: Elastic-2.0
"""Helpers to format MCP responses."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, Iterable, List, Optional, Tuple, Union

from allye_mcp.application.tool_base import ResolvedTeam, ToolResponse

TeamLike = Union[Mapping, ResolvedTeam, None]
# The line formatters put before user content (skills, todos).
CONTENT_MARKER = "**Content:**"


def text(content: str) -> ToolResponse:
    return {"content": [{"type": "text", "text": content}]}


def bullet_list(title: str, items: Iterable[str]) -> ToolResponse:
    body_lines: List[str] = [title, ""]
    body_lines.extend(f"- {item}" for item in items)
    return text("\n".join(body_lines))


def key_value(title: str, **values: str) -> ToolResponse:
    lines = [title, ""]
    lines.extend(f"{key}: {value}" for key, value in values.items())
    return text("\n".join(lines))


# Teams ([BR-10]) ----------------------------------------------------------


def _team_fields(team: Any) -> Tuple[Optional[str], Optional[str], Optional[str]]:
    """``(id, name, prefix)`` of a team mapping or :class:`ResolvedTeam`."""
    if isinstance(team, ResolvedTeam):
        return team.id, team.name, team.prefix
    if isinstance(team, Mapping):
        values = (team.get("id"), team.get("name"), team.get("prefix"))
        return tuple(str(v) if v else None for v in values)  # type: ignore[return-value]
    return None, None, None


def team_label(team: TeamLike) -> Optional[str]:
    """``<name> [<prefix>]`` with the parts the team has, or None."""
    _, name, prefix = _team_fields(team)
    parts = [name, f"[{prefix}]" if prefix else None]
    label = " ".join(part for part in parts if part)
    return label or None


def team_prefix(team: TeamLike) -> Optional[str]:
    """Short list label of a team: its prefix, else its name."""
    _, name, prefix = _team_fields(team)
    return prefix or name


def with_team_prefix(line: str, item: Mapping, show_team: bool) -> str:
    """``[<prefix>] <line>`` for lists without a project filter ([AC-12])."""
    prefix = team_prefix(item.get("team")) if show_team else None
    return f"[{prefix}] {line}" if prefix else line


def team_line(team: TeamLike) -> Optional[str]:
    """The one team line: ``Team: <name> [<prefix>] (<id>)``.

    None when there is no team (no id). A team known only by id renders
    ``Team: <id>``.
    """
    team_id = _team_fields(team)[0]
    if not team_id:
        return None
    label = team_label(team)
    return f"Team: {label} ({team_id})" if label else f"Team: {team_id}"


def entity_team(entity: Mapping) -> TeamLike:
    """The entity's own team: its ``team`` object, else its ``team_id``."""
    team_id = entity.get("team_id")
    found = entity.get("team")
    if isinstance(found, Mapping):
        return {**found, "id": found.get("id") or team_id}
    return {"id": team_id} if team_id else None


def _with_membership(team: TeamLike, members: Iterable[Any]) -> TeamLike:
    """``team`` completed with the name and prefix of the caller's cached
    membership of the same id (no API call); unchanged for non-members."""
    team_id, name, prefix = _team_fields(team)
    if not team_id or (name and prefix):
        return team
    wanted = team_id.lower()
    for member in members:
        if isinstance(member, Mapping) and str(member.get("id", "")).lower() == wanted:
            return {**member, "id": team_id}
    return team


def landing_team(entity: Any, sent: TeamLike, members: Iterable[Any] = ()) -> TeamLike:
    """The team a write's entity landed in ([D-21]).

    The entity's own team wins (the team sent keeps its full label when it is
    the same team); the team sent stands in when the entity carries none. An
    entity that is not team-scoped (``scope`` other than ``team``) has none.
    A partial team is completed from the cached ``members``.
    """
    if not isinstance(entity, Mapping):
        return sent
    scope = entity.get("scope")
    if scope and scope != "team":
        return None
    own = entity_team(entity)
    own_id = _team_fields(own)[0]
    if not own_id:
        return sent
    if own_id == _team_fields(sent)[0]:
        return sent
    return _with_membership(own, members)


def rendered_team_line(entity: Any) -> Optional[str]:
    """The team line a formatter rendered for ``entity`` (its own team)."""
    return team_line(entity_team(entity)) if isinstance(entity, Mapping) else None


def with_team_line(body: str, team: TeamLike, rendered: Optional[str] = None) -> str:
    """One placement rule: ``rendered`` (the team line the formatter wrote for
    the entity, in its header) becomes the team line of ``team``; without it,
    the line goes after line 1. No other line is ever changed, so content
    that contains ``Team:`` stays verbatim."""
    line = team_line(team)
    if not line:
        return body
    lines = body.split("\n")
    # Only the formatter's header is searched: never past a content block.
    header = lines[: lines.index(CONTENT_MARKER)] if CONTENT_MARKER in lines else lines
    if rendered and rendered in header:
        lines[header.index(rendered)] = line
        return "\n".join(lines)
    return "\n".join([lines[0], line, *lines[1:]])


def with_team(
    response: ToolResponse, team: TeamLike, rendered: Optional[str] = None
) -> ToolResponse:
    """A text response with the team line of ``team`` (see with_team_line)."""
    content = response.get("content") or []
    if not content or content[0].get("type") != "text":
        return response
    body = with_team_line(content[0]["text"], team, rendered)
    first = {**content[0], "text": body}
    return {**response, "content": [first, *content[1:]]}
