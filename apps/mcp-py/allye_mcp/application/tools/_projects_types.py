# SPDX-License-Identifier: Elastic-2.0
"""Shared request types for the Projects tools (projects/epics/specs/tasks)."""

from __future__ import annotations

import re
from typing import Annotated, Any, Iterable, List, Literal, Optional, Union

from pydantic import (
    AfterValidator,
    BeforeValidator,
    ConfigDict,
    Field,
    WithJsonSchema,
    model_validator,
)

from allye_mcp.application.tool_base import ToolRequest, UUIDStr

Priority = Literal["low", "medium", "high", "critical"]
SpecType = Literal["functional", "technical", "bugfix"]
SpecStatus = Literal[
    "draft", "in_review", "approved", "in_progress", "done", "cancelled"
]
TaskStatus = Literal["todo", "in_progress", "in_review", "done", "cancelled"]
EpicStatus = Literal["planned", "in_progress", "done", "cancelled"]
ProjectStatus = Literal["active", "archived"]
AnchorKind = Literal["BR", "AC", "D", "NFR", "Q"]

_KEY = r"[A-Z][A-Z0-9]{1,9}"
PROJECT_KEY_RE = re.compile(rf"^{_KEY}$")
ENTITY_KEY_RE = re.compile(rf"^{_KEY}-\d+$")
TASK_KEY_RE = re.compile(rf"^{_KEY}-\d+\.\d+$")
ANCHOR_RE = re.compile(r"^(BR|AC|D|NFR|Q)-\d{2,}$")
UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)


def is_uuid(value: Any) -> bool:
    return isinstance(value, str) and bool(UUID_RE.match(value))


def _normalize_ref(value: Any) -> Any:
    if not isinstance(value, str):
        return value
    value = value.strip()
    return value if is_uuid(value) else value.upper()


def _describe(value: str) -> str:
    if TASK_KEY_RE.match(value):
        return "a task key (tasks tool)"
    if ENTITY_KEY_RE.match(value):
        return "an epic/spec key"
    if PROJECT_KEY_RE.match(value):
        return "a project key"
    return "not a valid key or UUID"


def _ref_checker(label: str, pattern: "re.Pattern[str]", example: str):
    def check(value: str) -> str:
        if is_uuid(value) or pattern.match(value):
            return value
        raise ValueError(
            f"{label} expects a {label} key like {example} or a UUID; "
            f"'{value}' is {_describe(value)}"
        )

    return check


_check_project = _ref_checker("project", PROJECT_KEY_RE, "ALY")
_check_epic = _ref_checker("epic", ENTITY_KEY_RE, "ALY-3")
_check_spec = _ref_checker("spec", ENTITY_KEY_RE, "ALY-7")
_check_task = _ref_checker("task", TASK_KEY_RE, "ALY-7.3")

ProjectRef = Annotated[
    str,
    BeforeValidator(_normalize_ref),
    AfterValidator(_check_project),
    Field(description="Project KEY (ALY) or UUID."),
]
EpicRef = Annotated[
    str,
    BeforeValidator(_normalize_ref),
    AfterValidator(_check_epic),
    Field(description="Epic key (ALY-3) or UUID."),
]
SpecRef = Annotated[
    str,
    BeforeValidator(_normalize_ref),
    AfterValidator(_check_spec),
    Field(description="Spec key (ALY-7) or UUID."),
]
TaskRef = Annotated[
    str,
    BeforeValidator(_normalize_ref),
    AfterValidator(_check_task),
    Field(description="Task key (ALY-7.3) or UUID."),
]


def _check_anchor(value: str) -> str:
    if ANCHOR_RE.match(value):
        return value
    raise ValueError(
        f"invalid anchor '{value}': use KIND-NN with KIND in BR, AC, D, NFR, Q "
        "(e.g. AC-03)"
    )


AnchorRef = Annotated[
    str, BeforeValidator(_normalize_ref), AfterValidator(_check_anchor)
]

AppRef = Annotated[
    str,
    Field(min_length=1, max_length=120, description="App name or UUID."),
]

ProjectKeyStr = Annotated[
    str,
    Field(
        pattern=PROJECT_KEY_RE.pattern,
        description="2-10 chars, uppercase letters/digits, starts with a letter.",
    ),
]


# Validated as a UUID; advertised compactly because it repeats in every action.
TeamIdStr = Annotated[
    Optional[UUIDStr],
    WithJsonSchema(
        {
            "type": "string",
            "format": "uuid",
            "description": "Ignored.",
        }
    ),
]


def _team_id_field(description: str) -> Any:
    return Annotated[
        Optional[UUIDStr],
        WithJsonSchema(
            {"type": "string", "format": "uuid", "description": description}
        ),
    ]


# ``team_id`` where it has an effect: the project_list filter ([D-12]) and the
# team of a new project (project_create, [BR-02] cascade when omitted).
TeamFilterStr = _team_id_field("Only this team's projects; omit for all your teams.")
TeamOwnerStr = _team_id_field("Owner team; omit for your default or only team.")


def _normalize_me(value: Any) -> Any:
    if isinstance(value, str) and value.strip().lower() == "me":
        return "me"
    return value


# A user UUID or "me" (the caller); tools resolve "me" to the caller's UUID
# where the API only accepts UUIDs (task assignee on create/update/bulk).
UserRef = Annotated[
    Union[Literal["me"], UUIDStr],
    BeforeValidator(_normalize_me),
    WithJsonSchema({"type": "string", "description": "User UUID or 'me' (you)."}),
]

NOTE_MAX = 2000
_NOTE_DOC = (
    "Optional note recorded in the activity. `reason` and `comment` are "
    "aliases (both accepted on every transition)."
)


class ProjectsRequestBase(ToolRequest):
    """Base for every Projects action: strict fields, optional team context."""

    model_config = ConfigDict(extra="forbid")

    team_id: TeamIdStr = None


class TransitionNoteRequest(ProjectsRequestBase):
    """Transition with an optional note: ``reason`` and ``comment`` are aliases.

    The API names it ``comment`` on task transitions and spec_approve and
    ``reason`` on spec/epic back-to-draft/cancel/reopen; ``note`` returns the
    text to send under whichever name the endpoint expects.
    """

    reason: Optional[str] = Field(
        default=None, max_length=NOTE_MAX, description=_NOTE_DOC
    )
    comment: Optional[str] = Field(
        default=None, max_length=NOTE_MAX, description="Alias of reason."
    )

    @model_validator(mode="after")
    def _note_length(self) -> "TransitionNoteRequest":
        note = self.note
        if note and len(note) > NOTE_MAX:
            raise ValueError(f"reason + comment together exceed {NOTE_MAX} characters")
        return self

    @property
    def note(self) -> Optional[str]:
        parts: List[str] = []
        for value in (self.reason, self.comment):
            value = (value or "").strip()
            if value and value not in parts:
                parts.append(value)
        return "\n\n".join(parts) or None


class PagedRequest(ProjectsRequestBase):
    limit: int = Field(default=20, ge=1, le=100)
    offset: int = Field(default=0, ge=0)


# ``project_resolve`` ([D-01]): no team context at all (not even an ignored
# ``team_id``); no docstring, which would land in the tools/list schema.
class ProjectResolveRequest(ToolRequest):
    model_config = ConfigDict(extra="forbid")

    action: Literal["project_resolve"]
    repository_url: str = Field(min_length=1, max_length=500)


def require_any_field(model: Any, fields: Iterable[str], action: str) -> None:
    names: List[str] = list(fields)
    if not any(getattr(model, name, None) is not None for name in names):
        raise ValueError(f"{action} requires at least one of: {', '.join(names)}")


def check_clear(model: Any) -> None:
    """Reject a field that is both set and listed in ``clear`` (PATCH null)."""
    both = [f for f in getattr(model, "clear", None) or [] if getattr(model, f, None)]
    if both:
        raise ValueError(f"cannot set and clear {', '.join(both)} at once")


__all__ = [
    "ANCHOR_RE",
    "AnchorKind",
    "AnchorRef",
    "AppRef",
    "ENTITY_KEY_RE",
    "EpicRef",
    "EpicStatus",
    "PROJECT_KEY_RE",
    "PagedRequest",
    "Priority",
    "ProjectKeyStr",
    "ProjectRef",
    "ProjectResolveRequest",
    "TeamFilterStr",
    "TeamOwnerStr",
    "ProjectStatus",
    "ProjectsRequestBase",
    "SpecRef",
    "SpecStatus",
    "SpecType",
    "TASK_KEY_RE",
    "TaskRef",
    "TaskStatus",
    "TransitionNoteRequest",
    "UserRef",
    "check_clear",
    "is_uuid",
    "require_any_field",
]
