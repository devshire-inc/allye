# SPDX-License-Identifier: Elastic-2.0
"""Base abstractions for MCP tools."""

from __future__ import annotations

import re
from abc import ABC, abstractmethod
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import (
    Annotated,
    Any,
    ClassVar,
    Dict,
    List,
    Literal,
    Optional,
    Type,
    TypeVar,
)

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from allye_mcp.domain._service_base import run_in_context
from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.auth.errors import McpHttpError
from allye_mcp.infrastructure.context import AppContext

T = TypeVar("T")


def sanitize_null(value: Optional[T]) -> Optional[T]:
    """Convert string 'null' to None. Handles AI agents passing 'null' as string."""
    if value == "null" or value == "None" or value == "":
        return None
    return value


def sanitize_null_list(value: Optional[List[T]]) -> Optional[List[T]]:
    """Sanitize list values, converting 'null' string to None."""
    if value == "null" or value == "None" or value == "":  # type: ignore
        return None
    if isinstance(value, list):
        return [v for v in value if v != "null" and v != "None" and v != ""]
    return value


def normalize_markdown_newlines(value: Optional[T]) -> Optional[T]:
    """Un-escape literal ``\\n`` only when the content arrived flattened.

    Some MCP clients send the literal two-character sequence ``\\n`` instead of
    a real newline in markdown fields, flattening the content (``##`` headings
    stop rendering, everything becomes one paragraph).

    Conservative heuristic: if the text already contains a real newline, any
    ``\\n`` left in it is intentional (e.g. code samples like ``printf("\\n")``)
    and is preserved untouched. Only when there is NO real newline at all do we
    treat the ``\\n`` as a flattened newline and un-escape it.
    """
    if not value or not isinstance(value, str):
        return value
    if "\n" in value:  # already has a real newline → preserve everything
        return value
    if "\\n" in value:  # flattened: no real newline but has literal \n → un-escape
        return value.replace("\\n", "\n")  # type: ignore[return-value]
    return value


# =============================================================================
# Type aliases for common field types - generates proper JSON schema
# =============================================================================

# UUID string - format: uuid, with regex pattern validation
UUIDStr = Annotated[
    str,
    Field(
        pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
        json_schema_extra={"format": "uuid"},
    ),
]

# ISO 8601 date string (YYYY-MM-DD)
DateStr = Annotated[
    str,
    Field(
        pattern=r"^\d{4}-\d{2}-\d{2}$",
        json_schema_extra={"format": "date"},
        examples=["2025-01-15"],
    ),
]

# ISO 8601 datetime string (YYYY-MM-DDTHH:MM:SSZ or YYYY-MM-DD)
DateTimeStr = Annotated[
    str,
    Field(
        pattern=r"^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?)?$",
        json_schema_extra={"format": "date-time"},
        examples=["2025-01-15T10:30:00Z", "2025-01-15"],
    ),
]

# Markdown content - indicates rich text
MarkdownStr = Annotated[
    str,
    Field(
        json_schema_extra={"format": "markdown", "contentMediaType": "text/markdown"},
    ),
]

# Mermaid diagram hint for markdown fields
MERMAID_HINT = """
💡 **Tip**: You can use Mermaid code blocks to create visual diagrams.

Flowchart example:
```mermaid
graph TD
    A[Start] --> B{Decision}
    B -->|Yes| C[Action 1]
    B -->|No| D[Action 2]
```

Sequence diagram example:
```mermaid
sequenceDiagram
    participant U as User
    participant A as API
    U->>A: Request
    A-->>U: Response
```

Supported types: flowchart, sequenceDiagram, classDiagram, gantt, pie, mindmap, gitGraph.
"""

# Short title/name strings (1-300 chars)
TitleStr = Annotated[
    str,
    StringConstraints(min_length=1, max_length=300),
]

# Description strings (up to 1000 chars)
DescriptionStr = Annotated[
    str,
    StringConstraints(max_length=1000),
]

# Tag string (letters including accented chars, digits, hyphens, underscores)
TagStr = Annotated[
    str,
    Field(
        pattern=r"^[a-zA-ZÀ-ÿ0-9_-]+$",
        examples=["bug", "feature", "high-priority", "integration", "action-plan"],
    ),
]

# Category strings
CategoryStr = Annotated[
    str,
    StringConstraints(max_length=100),
]

# Language code (ISO 639-1)
LanguageStr = Annotated[
    str,
    Field(
        pattern=r"^[a-z]{2}(-[A-Z]{2})?$",
        examples=["pt", "en", "pt-BR", "en-US"],
    ),
]

# Version string (semver-like)
VersionStr = Annotated[
    str,
    Field(
        pattern=r"^[0-9]+(\.[0-9]+)*(-[a-zA-Z0-9]+)?$",
        max_length=20,
        examples=["1.0", "2.1.3", "1.0.0-beta"],
    ),
]

# Emoji string (single emoji or short code)
EmojiStr = Annotated[
    str,
    StringConstraints(max_length=10),
]


class ToolRequest(BaseModel):
    """Base request payload."""

    model_config = ConfigDict(extra="ignore")


ToolResponse = Dict[str, Any]


class TeamResolutionError(ValueError):
    """The [BR-02] tool error: no team could be resolved for this call."""


@dataclass(frozen=True)
class ResolvedTeam:
    """The team used by one team-needing call and where it came from."""

    id: str
    name: Optional[str]
    prefix: Optional[str]
    source: Literal["explicit", "default", "single"]


def format_team_choices(teams: Sequence[Any]) -> List[str]:
    """One ``  - <name> [<prefix>] (<id>)`` line per team (NFR-02)."""
    lines: List[str] = []
    for team in teams:
        if not isinstance(team, Mapping):
            continue
        prefix = str(team.get("prefix") or "")
        suffix = f" [{prefix}]" if prefix else ""
        lines.append(f"  - {team.get('name', '?')}{suffix} ({team.get('id', '?')})")
    return lines


_NEXT_STEP = (
    "Next: set a default team with team.team_set_default "
    'team_query="<name|prefix|id>", or pass team_id on this call.'
)


def _member_teams(teams: Sequence[Any]) -> List[Mapping[str, Any]]:
    return [t for t in teams if isinstance(t, Mapping) and t.get("id")]


def _resolved(
    team: Mapping[str, Any], source: Literal["explicit", "default", "single"]
) -> ResolvedTeam:
    name, prefix = team.get("name"), team.get("prefix")
    return ResolvedTeam(
        id=str(team["id"]),
        name=str(name) if name else None,
        prefix=str(prefix) if prefix else None,
        source=source,
    )


def _teams_display(teams: Sequence[Any]) -> str:
    return "\n".join(format_team_choices(teams))


async def refresh_user_teams(context: "AppContext") -> List[Dict[str, Any]]:
    """Reload the caller's memberships from ``/auth/profile`` into the cache.

    Only the membership cache changes; no team is selected.
    """
    profile = await run_in_context(context.api_client.get_profile)
    teams: Any = profile.get("teams") if isinstance(profile, Mapping) else None
    if not isinstance(teams, list):
        teams = []
    team_info = profile.get("team") if isinstance(profile, Mapping) else None
    if not teams and isinstance(team_info, Mapping) and team_info.get("id"):
        teams = [team_info]
    members = [dict(team) for team in teams if isinstance(team, Mapping)]
    context.user_teams = members
    return members


def _find_team(
    teams: Sequence[Mapping[str, Any]], team_id: str
) -> Optional[Mapping[str, Any]]:
    wanted = team_id.lower()
    return next((t for t in teams if str(t["id"]).lower() == wanted), None)


async def _refresh_for_explicit(
    context: "AppContext", explicit: str
) -> List[Mapping[str, Any]]:
    try:
        return _member_teams(await refresh_user_teams(context))
    except McpHttpError:
        raise
    except AllyeApiError as exc:
        context.logger.error("Team load for team_id check failed: %s", exc)
        raise TeamResolutionError(
            f"Could not load your teams to check team_id {explicit}: {exc}. "
            "Next: retry, or omit team_id (reads then send no team; writes use "
            "your default team, see team_set_default)."
        ) from exc


async def _default_team(context: "AppContext") -> Optional[Mapping[str, Any]]:
    try:
        team = await run_in_context(context.api_client.get_default_team)
    except McpHttpError:
        raise
    except AllyeApiError as exc:
        raise TeamResolutionError(
            "Could not read your default team "
            f"({exc.code or exc.status_code or 'API error'}). "
            "Next: pass team_id on this call."
        ) from exc
    if isinstance(team, Mapping) and team.get("id"):
        return team
    return None


async def resolve_team_id(
    context: "AppContext", explicit: Optional[str]
) -> ResolvedTeam:
    """Resolve the team of one team-needing call ([BR-02]).

    Cascade: explicit ``team_id`` (checked against the cached memberships,
    refreshed once from the profile on a miss; never a default read) → the API
    default team (one read) → the caller's only team →
    :class:`TeamResolutionError` listing the teams and the next step.
    """
    teams = _member_teams(context.user_teams or [])
    if explicit:
        match = _find_team(teams, explicit)
        if match is None:
            # The cache may be empty or stale: refresh it once, then re-match.
            teams = await _refresh_for_explicit(context, explicit)
            match = _find_team(teams, explicit)
        if match is not None:
            resolved = _resolved(match, "explicit")
        elif not teams:
            raise TeamResolutionError(
                f"team_id {explicit} is not one of your teams: no teams were "
                "found for this user. Next: call `initialize`, then retry, or "
                "omit team_id."
            )
        else:
            raise TeamResolutionError(
                f"team_id {explicit} is not one of your teams.\n"
                f"Your teams:\n{_teams_display(teams)}\n\n{_NEXT_STEP}"
            )
    else:
        default = await _default_team(context)
        if default is not None:
            resolved = _resolved(default, "default")
        else:
            if not teams:
                teams = _member_teams(await refresh_user_teams(context))
            if len(teams) == 1:
                resolved = _resolved(teams[0], "single")
            elif not teams:
                raise TeamResolutionError(
                    "Team resolution failed: no teams were found for this user. "
                    "Next: ask an admin to add you to a team, or pass team_id."
                )
            else:
                raise TeamResolutionError(
                    "No default team is set and you belong to several teams.\n"
                    f"Your teams:\n{_teams_display(teams)}\n\n{_NEXT_STEP}"
                )
    context.logger.info("team.resolved source=%s", resolved.source)
    return resolved


_CAMEL_BOUNDARY = re.compile(r"(?<!^)(?=[A-Z])")
_MAX_LISTED_UNKNOWN = 10
_MAX_KEY_CHARS = 64


def _snake_case(name: str) -> str:
    return _CAMEL_BOUNDARY.sub("_", name).lower()


def unknown_fields_error(
    model: Type[BaseModel], arguments: Mapping[str, Any], tool_name: str
) -> Optional[str]:
    """Describe top-level keys of ``arguments`` that ``model`` does not declare.

    Returns ``None`` when every key is a declared field. Otherwise the text
    names each unknown field, lists the allowed fields, suggests the
    snake_case form of a camelCase key when that is a field, and closes with
    the next action. Nested values are not inspected.
    """
    if not isinstance(arguments, Mapping):
        return None
    fields = model.model_fields
    unknown = [str(key) for key in arguments if key not in fields]
    if not unknown:
        return None
    described: List[str] = []
    for key in unknown[:_MAX_LISTED_UNKNOWN]:
        snake = _snake_case(key)
        hint = f" (did you mean `{snake}`?)" if snake != key and snake in fields else ""
        # repr: no raw newlines/control chars; truncated to bound log size.
        described.append(f"{repr(key)[:_MAX_KEY_CHARS]}{hint}")
    hidden = len(unknown) - _MAX_LISTED_UNKNOWN
    if hidden > 0:
        described.append(f"(+{hidden} more)")
    allowed = ", ".join(f"`{name}`" for name in sorted(fields))
    label = "field" if len(unknown) == 1 else "fields"
    return (
        f"Unknown {label} for {tool_name}: {', '.join(described)}. "
        f"Allowed fields: {allowed}. "
        "Next: remove or rename the field and retry."
    )


class Tool(ABC):
    """Interface implemented by all tools."""

    name: str
    description: str
    request_model: Type[ToolRequest] = ToolRequest
    # Opt-in: reject unknown top-level fields with a descriptive error.
    reject_unknown_fields: ClassVar[bool] = False

    def schema(self) -> Dict[str, Any]:
        """Return JSON schema describing the tool arguments."""
        return {
            "name": self.name,
            "description": self.description,
            "inputSchema": self.request_model.model_json_schema(),
        }

    async def execute(
        self, raw_arguments: Dict[str, Any], context: AppContext
    ) -> ToolResponse:
        """Validate raw arguments and run the tool."""
        arguments = raw_arguments or {}
        if self.reject_unknown_fields:
            error = unknown_fields_error(self.request_model, arguments, self.name)
            if error:
                raise ValueError(error)
        payload = self.request_model.model_validate(arguments)
        return await self.run(payload, context)

    @abstractmethod
    async def run(self, payload: ToolRequest, context: AppContext) -> ToolResponse:
        """Execute business logic and return a MCP-formatted response."""


__all__ = [
    "CategoryStr",
    "DateStr",
    "DateTimeStr",
    "DescriptionStr",
    "EmojiStr",
    "LanguageStr",
    "MarkdownStr",
    "MERMAID_HINT",
    "ResolvedTeam",
    "TeamResolutionError",
    "format_team_choices",
    "normalize_markdown_newlines",
    "refresh_user_teams",
    "TagStr",
    "TitleStr",
    "Tool",
    "ToolRequest",
    "ToolResponse",
    "UUIDStr",
    "VersionStr",
    "resolve_team_id",
    "sanitize_null",
    "sanitize_null_list",
    "unknown_fields_error",
]
