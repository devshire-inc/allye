# SPDX-License-Identifier: Elastic-2.0
"""Request models of the ``specs`` tool (one per action, 19 in total)."""

from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional, Union

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    field_validator,
    model_validator,
)

from allye_mcp.application.tool_base import MarkdownStr, TagStr, UUIDStr
from allye_mcp.application.tools._projects_types import (
    ENTITY_KEY_RE,
    AnchorKind,
    AnchorRef,
    AppRef,
    EpicRef,
    PagedRequest,
    Priority,
    ProjectRef,
    ProjectsRequestBase,
    SpecRef,
    SpecStatus,
    SpecType,
    TransitionNoteRequest,
    is_uuid,
    require_any_field,
)
from allye_mcp.domain.tasks import BULK_MAX_ITEMS

TitleField = Field(min_length=1, max_length=300)
APPROVE_RULE = (
    "spec_approve requires user_requested=true: approve ONLY when the user "
    "explicitly asked you to approve this spec in this conversation, never on "
    "your own initiative or as a step of a larger flow"
)


class SpecListRequest(PagedRequest):
    action: Literal["spec_list"]
    project: Optional[ProjectRef] = Field(
        default=None,
        description="Project KEY or UUID. Omit to list specs of all your teams.",
    )
    epic: Optional[str] = Field(
        default=None, description="Epic key/UUID, or 'none' for specs without epic."
    )
    status: Optional[SpecStatus] = Field(
        default=None, description="Explicit status wins over include_* flags."
    )
    include_done: bool = True
    include_cancelled: bool = False
    type: Optional[SpecType] = None
    owner_id: Optional[Union[Literal["me"], UUIDStr]] = Field(
        default=None, description="Owner UUID or 'me'."
    )
    app: Optional[AppRef] = None
    query: Optional[str] = Field(default=None, max_length=200)

    @field_validator("epic")
    @classmethod
    def _epic(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        value = value.strip()
        if value.lower() == "none":
            return "none"
        if is_uuid(value):
            return value
        if ENTITY_KEY_RE.match(value.upper()):
            return value.upper()
        raise ValueError(
            f"epic expects an epic key like ALY-3, a UUID or 'none'; got '{value}'"
        )

    @model_validator(mode="after")
    def _app_needs_project(self) -> "SpecListRequest":
        if self.app and not self.project:
            raise ValueError("app filter requires project (the app's project KEY)")
        return self


class SpecGetRequest(ProjectsRequestBase):
    action: Literal["spec_get"]
    spec: SpecRef
    version: Optional[int] = Field(
        default=None, ge=1, description="Read a historical version."
    )
    include_content: bool = True


class SpecContextRequest(ProjectsRequestBase):
    action: Literal["spec_context"]
    spec: SpecRef
    include_content: bool = True
    include_done_tasks: bool = True


class SpecCreateRequest(ProjectsRequestBase):
    action: Literal["spec_create"]
    project: ProjectRef
    title: str = TitleField
    type: SpecType
    content: Optional[MarkdownStr] = Field(
        default=None, description="Markdown, no size limit; empty when omitted."
    )
    epic: Optional[EpicRef] = None
    priority: Optional[Priority] = Field(default=None, description="Default medium.")
    tags: Optional[List[TagStr]] = None
    apps: Optional[List[AppRef]] = Field(
        default=None, description="App names or UUIDs."
    )


# Planned task: extra plan fields (files, verify...) are dropped (D-07).
class SpecValidateTaskInput(BaseModel):
    model_config = ConfigDict(extra="ignore")

    temp_id: Optional[str] = Field(default=None, min_length=1, max_length=64)
    title: str = TitleField
    refs: List[AnchorRef] = Field(default_factory=list, max_length=50)


class SpecValidateRequest(ProjectsRequestBase):
    action: Literal["spec_validate"]
    project: ProjectRef
    content: MarkdownStr
    title: Optional[str] = Field(default=None, min_length=1, max_length=300)
    type: Optional[SpecType] = None
    epic: Optional[EpicRef] = None
    apps: Optional[List[AppRef]] = None
    tasks: Optional[List[SpecValidateTaskInput]] = Field(
        default=None, max_length=BULK_MAX_ITEMS
    )


class SpecUpdateRequest(ProjectsRequestBase):
    action: Literal["spec_update"]
    spec: SpecRef
    title: Optional[str] = Field(default=None, min_length=1, max_length=300)
    content: Optional[MarkdownStr] = None
    change_note: Optional[str] = Field(
        default=None,
        max_length=2000,
        description="What changed and why. Required when the spec is in_progress.",
    )
    priority: Optional[Priority] = None
    type: Optional[SpecType] = None
    epic: Optional[EpicRef] = Field(
        default=None, description="Move the spec into this epic."
    )
    detach_epic: Optional[bool] = Field(
        default=None, description="true: remove the spec from its epic."
    )
    tags: Optional[List[TagStr]] = None
    apps: Optional[List[AppRef]] = Field(
        default=None, description="Full list of app names/UUIDs."
    )
    base_version: Optional[int] = Field(default=None, ge=1)

    @model_validator(mode="after")
    def _check(self) -> "SpecUpdateRequest":
        require_any_field(
            self,
            (
                "title",
                "content",
                "change_note",
                "priority",
                "type",
                "epic",
                "detach_epic",
                "tags",
                "apps",
            ),
            "spec_update",
        )
        if self.epic and self.detach_epic:
            raise ValueError("use either epic (move) or detach_epic=true, not both")
        return self


class SpecSubmitRequest(ProjectsRequestBase):
    action: Literal["spec_submit"]
    spec: SpecRef


class SpecBackToDraftRequest(TransitionNoteRequest):
    action: Literal["spec_back_to_draft"]
    spec: SpecRef


def _approve_schema(schema: Dict[str, Any]) -> None:
    schema.setdefault("required", [])
    if "user_requested" not in schema["required"]:
        schema["required"].append("user_requested")
    schema["properties"]["user_requested"] = {
        "const": True,
        "type": "boolean",
        "description": "true only if the user explicitly asked to approve.",
    }


class SpecApproveRequest(TransitionNoteRequest):
    model_config = ConfigDict(extra="forbid", json_schema_extra=_approve_schema)

    action: Literal["spec_approve"]
    spec: SpecRef
    user_requested: StrictBool = False
    version: Optional[int] = Field(
        default=None,
        ge=1,
        description="Version the user read; rejected if it is no longer current.",
    )

    @model_validator(mode="after")
    def _explicit(self) -> "SpecApproveRequest":
        if self.user_requested is not True:
            raise ValueError(APPROVE_RULE)
        return self


class SpecRemoveApprovalRequest(ProjectsRequestBase):
    action: Literal["spec_remove_approval"]
    spec: SpecRef


class SpecCancelRequest(TransitionNoteRequest):
    action: Literal["spec_cancel"]
    spec: SpecRef


class SpecReopenRequest(TransitionNoteRequest):
    action: Literal["spec_reopen"]
    spec: SpecRef


class SpecVersionsRequest(ProjectsRequestBase):
    action: Literal["spec_versions"]
    spec: SpecRef
    limit: int = Field(default=20, ge=1, le=100)


class SpecDiffRequest(ProjectsRequestBase):
    action: Literal["spec_diff"]
    spec: SpecRef
    from_version: Optional[int] = Field(default=None, ge=1)
    to_version: Optional[int] = Field(
        default=None, ge=1, description="Default: current-1 → current."
    )
    max_lines: int = Field(default=400, ge=10, le=5000)


class SpecAnchorsRequest(ProjectsRequestBase):
    action: Literal["spec_anchors"]
    spec: SpecRef
    kind: Optional[AnchorKind] = None
    include_deprecated: bool = False


class SpecCoverageRequest(ProjectsRequestBase):
    action: Literal["spec_coverage"]
    spec: SpecRef


class SpecDependencyAddRequest(ProjectsRequestBase):
    action: Literal["spec_dependency_add"]
    spec: SpecRef
    depends_on: SpecRef


class SpecDependencyRemoveRequest(ProjectsRequestBase):
    action: Literal["spec_dependency_remove"]
    spec: SpecRef
    depends_on: SpecRef


class SpecStaleRequest(ProjectsRequestBase):
    action: Literal["spec_stale"]
    project: Optional[ProjectRef] = Field(
        default=None, description="Omit to scan every project you can read."
    )
    days: int = Field(default=7, ge=1, le=365)
    limit: int = Field(default=20, ge=1, le=100)


SPEC_REQUEST_MODELS = {
    "spec_list": SpecListRequest,
    "spec_get": SpecGetRequest,
    "spec_context": SpecContextRequest,
    "spec_create": SpecCreateRequest,
    "spec_validate": SpecValidateRequest,
    "spec_update": SpecUpdateRequest,
    "spec_submit": SpecSubmitRequest,
    "spec_back_to_draft": SpecBackToDraftRequest,
    "spec_approve": SpecApproveRequest,
    "spec_remove_approval": SpecRemoveApprovalRequest,
    "spec_cancel": SpecCancelRequest,
    "spec_reopen": SpecReopenRequest,
    "spec_versions": SpecVersionsRequest,
    "spec_diff": SpecDiffRequest,
    "spec_anchors": SpecAnchorsRequest,
    "spec_coverage": SpecCoverageRequest,
    "spec_dependency_add": SpecDependencyAddRequest,
    "spec_dependency_remove": SpecDependencyRemoveRequest,
    "spec_stale": SpecStaleRequest,
}

__all__ = [
    "APPROVE_RULE",
    "SPEC_REQUEST_MODELS",
    "SpecValidateTaskInput",
    *[model.__name__ for model in SPEC_REQUEST_MODELS.values()],
]
