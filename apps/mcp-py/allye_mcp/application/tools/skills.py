# SPDX-License-Identifier: Elastic-2.0

from __future__ import annotations

import json
from collections.abc import Mapping
from typing import Any, Dict, List, Literal, Optional, Union, cast

from pydantic import (
    AliasChoices,
    BaseModel,
    ConfigDict,
    Field,
    model_validator,
)

from allye_mcp.application.formatters.skill import (
    _format_internal_skill as _format_skill,
    _format_skill_decision,
    _format_skill_grant,
    _format_skill_submission,
    _format_skill_resolution,
    _format_skill_lifecycle,
    _format_skill_release,
    _format_skill_distribution,
    _format_skill_compatibility,
)
from allye_mcp.application.presenters import (
    entity_team,
    landing_team,
    rendered_team_line,
    text,
    with_team,
)
from allye_mcp.application.tool_base import (
    DescriptionStr,
    MERMAID_HINT,
    MarkdownStr,
    ResolvedTeam,
    TitleStr,
    Tool,
    ToolRequest,
    UUIDStr,
    normalize_markdown_newlines,
    resolve_team_id,
    sanitize_null,
)
from allye_mcp.domain.skills import InternalSkillFilters, SkillService
from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.context import AppContext
from allye_mcp.infrastructure.auth.errors import McpHttpError


class CanonicalSkillFile(BaseModel):
    """Transport-only canonical file. The API owns every validation rule."""

    model_config = ConfigDict(extra="forbid")

    path: str = Field(min_length=1, max_length=1000)
    bytes: Union[str, List[int]]
    kind: Optional[Literal["file", "symlink", "binary"]] = None


class CanonicalSkillPackage(BaseModel):
    """Exact API validation request; no local path or script policy exists here."""

    model_config = ConfigDict(extra="forbid")

    contractVersion: Literal["1.0"]
    files: List[CanonicalSkillFile] = Field(min_length=1)
    license: Optional[str] = Field(default=None, max_length=255)
    origin: Optional[dict] = None
    compatibility: Optional[dict] = None


class SkillImportFile(BaseModel):
    """Validated file payload for personal skill imports."""

    model_config = ConfigDict(extra="forbid")

    path: str = Field(
        min_length=1, max_length=500, description="Safe relative source path."
    )
    content: MarkdownStr = Field(description="Markdown skill content.")
    name: Optional[TitleStr] = Field(default=None, description="Optional skill name.")
    description: Optional[DescriptionStr] = Field(
        default=None, description="Optional skill description."
    )
    category: Optional[
        Literal[
            "frontend",
            "backend",
            "mobile",
            "fullstack",
            "devops",
            "infrastructure",
            "architecture",
            "code_review",
            "testing",
            "security",
            "documentation",
            "performance",
            "other",
        ]
    ] = Field(default=None, description="Optional skill category.")
    supported_agents: Optional[List[str]] = Field(
        default=None, description="Optional compatible agents."
    )
    canonical_package: Optional[CanonicalSkillPackage] = Field(
        default=None,
        description="Full canonical package forwarded unchanged to the API.",
    )


SkillsAction = Literal[
    "skill_validate",
    "skill_create",
    "skill_list",
    "skill_resolve",
    "skill_get",
    "skill_list_grants",
    "skill_grant",
    "skill_revoke_grant",
    "skill_update",
    "skill_archive",
    "skill_revoke",
    "skill_get_lifecycle",
    "skill_delete",
    "skill_fork",
    "skill_fork_personal",
    "skill_export",
    "skill_import_github",
    "skill_import_personal",
    "skill_import_personal_file",
    "skill_export_merged",
    "skill_create_revision",
    "skill_release_create",
    "skill_release_publish",
    "skill_release_deprecate",
    "skill_release_revoke",
    "skill_release_list",
    "skill_release_get",
    "skill_compatibility",
    "skill_artifact_compatibility",
    "skill_distribution_export",
    "skill_distribution_request",
    "skill_distribution_results",
    "skill_distribution_remove",
    "skill_distribution_update",
    "skill_distribution_rollback",
    "skill_distribution_complete",
    "skill_distribution_fail",
    "skill_list_revisions",
    "skill_submit_revision",
    "skill_submit_for_review",
    "skill_get_submission",
    "skill_approve_submission",
    "skill_reject_submission",
    "skill_get_submission_decision",
    "skill_review_revision",
    "skill_reopen_revision",
]


def _skill_action_choices() -> list[str]:
    return [
        "skill_validate",
        "skill_create",
        "skill_list",
        "skill_resolve",
        "skill_get",
        "skill_list_grants",
        "skill_grant",
        "skill_revoke_grant",
        "skill_update",
        "skill_archive",
        "skill_revoke",
        "skill_get_lifecycle",
        "skill_delete",
        "skill_fork",
        "skill_fork_personal",
        "skill_export",
        "skill_import_github",
        "skill_import_personal",
        "skill_import_personal_file",
        "skill_export_merged",
        "skill_create_revision",
        "skill_release_create",
        "skill_release_publish",
        "skill_release_deprecate",
        "skill_release_revoke",
        "skill_release_list",
        "skill_release_get",
        "skill_compatibility",
        "skill_artifact_compatibility",
        "skill_distribution_export",
        "skill_distribution_request",
        "skill_distribution_results",
        "skill_distribution_remove",
        "skill_distribution_update",
        "skill_distribution_rollback",
        "skill_distribution_complete",
        "skill_distribution_fail",
        "skill_list_revisions",
        "skill_submit_revision",
        "skill_submit_for_review",
        "skill_get_submission",
        "skill_approve_submission",
        "skill_reject_submission",
        "skill_get_submission_decision",
        "skill_review_revision",
        "skill_reopen_revision",
    ]


_INTERNAL_SKILL_SCOPES = {"personal", "team", "organization"}
_ALLOWED_SKILL_SCOPES = _INTERNAL_SKILL_SCOPES

# Legacy input remains structurally accepted only to return the API-owned
# retirement diagnostic; all active scopes stay internal.
SkillScopeValue = Literal["personal", "team", "organization", "marketplace"]
MARKETPLACE_RETIRED = (
    "HTTP 410 Gone · MARKETPLACE_RETIRED · "
    "The public marketplace was retired; use the internal Skills library."
)


def _retirement_response(error: AllyeApiError):
    if (
        error.status_code == 410
        and error.code == "MARKETPLACE_RETIRED"
        and error.api_message
    ):
        return text(
            f"HTTP {error.status_code} Gone · {error.code} · {error.api_message}"
        )
    return None


SkillCategoryValue = Literal[
    "frontend",
    "backend",
    "mobile",
    "fullstack",
    "devops",
    "infrastructure",
    "architecture",
    "code_review",
    "testing",
    "security",
    "documentation",
    "performance",
    "other",
]
SkillLifecycleValue = Literal[
    "draft",
    "in_review",
    "published",
    "approved",
    "rejected",
    "archived",
    "deprecated",
    "revoked",
]
SkillSubmissionScopeValue = Literal["team", "organization"]

_ALLOWED_SKILL_CATEGORIES = {
    "frontend",
    "backend",
    "mobile",
    "fullstack",
    "devops",
    "infrastructure",
    "architecture",
    "code_review",
    "testing",
    "security",
    "documentation",
    "performance",
    "other",
}

_ALLOWED_EXPORT_FORMATS = {
    "cursor",
    "claude",
    "copilot",
    "windsurf",
    "opencode",
    "codex",
    "gemini",
}


class PersonalSkillForkRequest(ToolRequest):
    """Structural input for the personal-only release fork action."""

    model_config = ConfigDict(extra="forbid")

    action: Literal["skill_fork_personal"]
    skill_id: UUIDStr
    source_release_id: UUIDStr
    skill_name: Optional[TitleStr] = Field(default=None, description="Skill name.")


class SkillsRequest(ToolRequest):
    model_config = ConfigDict(extra="forbid")

    action: SkillsAction
    team_id: Optional[UUIDStr] = Field(
        default=None, description="Associated team ID (UUID)."
    )

    id: Optional[UUIDStr] = Field(
        default=None, description="Primary resource ID (UUID)."
    )
    limit: int = Field(default=20, ge=1, le=100, description="Result limit.")
    offset: int = Field(
        default=0, ge=0, description="Pagination offset (when supported)."
    )
    query: Optional[str] = Field(default=None, description="Filter/search term.")

    skill_id: Optional[UUIDStr] = Field(default=None, description="Skill ID (UUID).")
    skill_package: Optional[CanonicalSkillPackage] = Field(
        default=None,
        description="CanonicalSkillPackage sent unchanged to the API validator.",
    )
    subject_id: Optional[UUIDStr] = Field(
        default=None,
        description="Grant subject user ID (UUID) for skill_grant or skill_revoke_grant.",
    )
    skill_scope: Optional[SkillScopeValue] = Field(
        default=None,
        validation_alias=AliasChoices("skill_scope", "scope"),
        description="Internal skill scope for reads/writes. Values: personal, team, organization.",
    )
    skill_name: Optional[TitleStr] = Field(default=None, description="Skill name.")
    source_release_id: Optional[UUIDStr] = Field(
        default=None,
        description="Exact approved/current SkillRevision ID to fork.",
    )
    skill_slug: Optional[str] = Field(
        default=None, description="Skill slug (auto-generated if not provided)."
    )
    skill_description: Optional[DescriptionStr] = Field(
        default=None, description="Skill description."
    )
    skill_content: Optional[MarkdownStr] = Field(
        default=None, description=f"Skill content (Markdown).{MERMAID_HINT}"
    )
    skill_team_id: Optional[UUIDStr] = Field(
        default=None, description="Team ID for team-scoped skills (UUID)."
    )
    skill_export_format: Optional[str] = Field(
        default=None,
        description="Export format. Values: cursor, claude, copilot, windsurf.",
    )
    lifecycle_reason: Optional[str] = Field(
        default=None,
        min_length=1,
        max_length=2000,
        description="Mandatory reason for skill_archive or skill_revoke.",
    )
    skill_is_active: Optional[bool] = Field(
        default=None, description="Whether the skill is active."
    )
    skill_paths: Optional[List[str]] = Field(
        default=None,
        description="GitHub Markdown paths for skill_import_github or skill_import_personal (defaults to SKILL.md).",
    )
    skill_category: Optional[SkillCategoryValue] = Field(
        default=None,
        validation_alias=AliasChoices("skill_category", "category"),
        description="Skill category. REQUIRED for skill_create; also filters internal reads.",
    )
    skill_owner_id: Optional[UUIDStr] = Field(
        default=None,
        validation_alias=AliasChoices("skill_owner_id", "ownerId", "owner_id", "owner"),
        description="Internal skill owner/container ID filter.",
    )
    skill_lifecycle: Optional[SkillLifecycleValue] = Field(
        default=None,
        validation_alias=AliasChoices("skill_lifecycle", "lifecycle", "status"),
        description="Lifecycle status filter for internal skills.",
    )
    skill_runtime: Optional[str] = Field(
        default=None,
        min_length=1,
        max_length=100,
        validation_alias=AliasChoices("skill_runtime", "runtime"),
        description="Supported runtime/agent filter for internal skills.",
    )
    skill_order_by: Optional[Literal["updated_at"]] = Field(
        default=None,
        validation_alias=AliasChoices("skill_order_by", "orderBy", "order_by"),
        description="Server ordering. Internal library uses deterministic updated_at ordering.",
    )
    skill_source_branch: Optional[str] = Field(
        default=None, description="Git branch resolved for personal GitHub import."
    )
    skill_files: Optional[List[SkillImportFile]] = Field(
        default=None, description="Validated personal file import items."
    )

    skill_ids: Optional[List[UUIDStr]] = Field(
        default=None,
        description="List of skill IDs for merged export.",
    )
    repo_url: Optional[str] = Field(
        default=None,
        description="GitHub repository URL for import (e.g.: https://github.com/owner/repo).",
    )
    revision_id: Optional[UUIDStr] = Field(
        default=None, description="Skill revision ID."
    )
    release_id: Optional[UUIDStr] = Field(
        default=None,
        description="Canonical SkillRevision release ID (release_id alias).",
    )
    canonical_hash: Optional[str] = Field(
        default=None,
        min_length=64,
        max_length=64,
        description="Immutable SHA-256 canonical release hash audited by the API.",
    )
    contract_version: Optional[str] = Field(
        default=None,
        min_length=1,
        max_length=100,
        description="Stable runtime contract version forwarded unchanged to the API evaluator.",
    )
    allow_experimental: Optional[bool] = Field(
        default=None,
        description="Explicit acknowledgement required by the API for experimental compatibility.",
    )
    distribution_id: Optional[UUIDStr] = Field(
        default=None, description="Logical distribution ledger ID."
    )
    target_release_id: Optional[UUIDStr] = Field(
        default=None,
        description="Explicit historical SkillRevision ID requested for rollback.",
    )
    rollback_reason: Optional[str] = Field(
        default=None,
        min_length=1,
        max_length=2000,
        description="Optional rollback reason persisted by the API audit trail.",
    )
    distribution_runtime: Optional[str] = Field(
        default=None,
        min_length=1,
        max_length=100,
        description="Runtime that observed distribution evidence.",
    )
    runtime_version: Optional[str] = Field(
        default=None,
        min_length=1,
        max_length=100,
        description="Exact runtime version observed by the adapter.",
    )
    verified_at: Optional[str] = Field(
        default=None,
        min_length=1,
        max_length=100,
        description="Adapter verification timestamp (ISO-8601).",
    )
    distribution_ids: Optional[List[str]] = Field(
        default=None,
        description="Logical distribution operation IDs to aggregate through the API.",
    )
    target: Optional[str] = Field(
        default=None,
        min_length=1,
        max_length=500,
        description="Logical distribution target; never a local file-write instruction.",
    )
    base_release_id: Optional[UUIDStr] = Field(
        default=None, description="Canonical release ID observed before update."
    )
    observed_hash: Optional[str] = Field(
        default=None,
        min_length=64,
        max_length=64,
        description="Runtime-observed SHA-256 evidence.",
    )
    idempotency_key: Optional[str] = Field(
        default=None,
        min_length=1,
        max_length=255,
        description="Explicit API idempotency key for a distribution request.",
    )
    failure_code: Optional[str] = Field(
        default=None,
        min_length=1,
        max_length=100,
        description="Runtime failure code for skill_distribution_fail.",
    )
    failure_message: Optional[str] = Field(
        default=None,
        min_length=1,
        max_length=2000,
        description="Runtime failure diagnostic for skill_distribution_fail.",
    )
    release_version: Optional[str] = Field(
        default=None, description="Canonical SemVer for skill_release_publish."
    )
    release_changelog: Optional[str] = Field(
        default=None,
        min_length=1,
        max_length=2000,
        description="Immutable changelog for skill_release_publish.",
    )
    release_include_content: Optional[bool] = Field(
        default=False,
        description="Include release content for skill_release_get when the API authorizes it.",
    )
    submission_id: Optional[UUIDStr] = Field(
        default=None, description="Skill submission ID."
    )
    submission_tenant_id: Optional[UUIDStr] = Field(
        default=None,
        validation_alias=AliasChoices("submission_tenant_id", "tenant_id"),
        description="Tenant/container assertion for a review submission.",
    )
    submission_comment: Optional[str] = Field(
        default=None,
        validation_alias=AliasChoices("submission_comment", "comment"),
        max_length=2000,
        description="Optional review submission comment.",
    )
    decision_comment: Optional[str] = Field(
        default=None,
        max_length=2000,
        description="Required justification for skill_approve_submission or skill_reject_submission.",
    )
    decision_version: Optional[str] = Field(
        default=None,
        description="Optional SemVer assigned to the approved release.",
    )
    review_decision: Optional[str] = Field(
        default=None, description="approve or reject"
    )
    review_reason: Optional[str] = Field(default=None, description="Review reason.")
    official_only: bool = Field(
        default=True,
        description="Only approved/current revisions (default: true); set false explicitly for workspace/draft export.",
    )

    @model_validator(mode="before")
    @classmethod
    def _normalize_filter_aliases(cls, values: object) -> object:
        if not isinstance(values, dict):
            return values

        normalized = dict(values)
        if (
            normalized.get("action")
            in {
                "skill_distribution_export",
                "skill_distribution_update",
                "skill_distribution_rollback",
                "skill_distribution_complete",
                "skill_distribution_fail",
            }
            and "runtime" in normalized
        ):
            normalized["distribution_runtime"] = normalized.pop("runtime")
        if normalized.get("action") == "skill_list" and normalized.get("lifecycle") in {
            "draft",
            "in_review",
            "rejected",
            "archived",
            "revoked",
            "published",
        }:
            raise ValueError("skill_list only accepts approved/current lifecycle")
        aliases = {
            "skill_scope": ("scope",),
            "skill_category": ("category",),
            "skill_owner_id": ("ownerId", "owner_id", "owner"),
            "skill_lifecycle": ("lifecycle", "status"),
            "skill_runtime": ("runtime",),
            "skill_order_by": ("orderBy", "order_by"),
        }
        for field_name, field_aliases in aliases.items():
            present = [
                name for name in (field_name, *field_aliases) if name in normalized
            ]
            if len(present) > 1:
                raise ValueError(
                    f"Use only one alias for {field_name}: {', '.join(present)}"
                )
            if present and present[0] != field_name:
                normalized[field_name] = normalized.pop(present[0])
        return normalized

    @classmethod
    def model_json_schema(cls, *args: object, **kwargs: object) -> dict:
        schema = super().model_json_schema(*args, **kwargs)
        properties = schema.setdefault("properties", {})
        aliases = {
            "skill_scope": (("scope", "Canonical internal scope alias."),),
            "skill_category": (("category", "Canonical internal category alias."),),
            "skill_owner_id": (
                ("ownerId", "Canonical owner/container ID alias."),
                ("owner_id", "Compatibility owner/container ID alias."),
                ("owner", "Compatibility owner/container ID alias."),
            ),
            "skill_lifecycle": (
                ("lifecycle", "Canonical lifecycle alias."),
                ("status", "Compatibility lifecycle alias."),
            ),
            "skill_runtime": (("runtime", "Canonical supported runtime alias."),),
            "skill_order_by": (
                ("orderBy", "Canonical server ordering alias."),
                ("order_by", "Compatibility server ordering alias."),
            ),
        }
        for source, alias_specs in aliases.items():
            if source in properties:
                for alias, description in alias_specs:
                    properties[alias] = {
                        **properties[source],
                        "description": description,
                    }
        return schema


_SKILL_WRITES = frozenset(
    {
        "skill_create",
        "skill_grant",
        "skill_revoke_grant",
        "skill_update",
        "skill_archive",
        "skill_revoke",
        "skill_delete",
        "skill_fork",
        "skill_create_revision",
        "skill_release_create",
        "skill_release_publish",
        "skill_release_deprecate",
        "skill_release_revoke",
        "skill_distribution_export",
        "skill_distribution_request",
        "skill_distribution_remove",
        "skill_distribution_update",
        "skill_distribution_rollback",
        "skill_distribution_complete",
        "skill_distribution_fail",
        "skill_submit_revision",
        "skill_submit_for_review",
        "skill_approve_submission",
        "skill_reject_submission",
        "skill_review_revision",
        "skill_reopen_revision",
    }
)


# Calls that carry a team ([BR-02]); create/fork only for scope=team.
# Distribution results is a POST-style read that allye-api's team gate still
# requires (ALY-27 [D-03]): it resolves a team but echoes none.
_TEAM_CALLS = _SKILL_WRITES | {"skill_distribution_results"}
# POST-style reads the API exempts from the team gate (ALY-27 [BR-02], [D-03]):
# they send a team only when team_id is given, membership-checked ([BR-03]).
_EXEMPT_POSTS = frozenset(
    {"skill_validate", "skill_compatibility", "skill_artifact_compatibility"}
)
_SCOPED_WRITES = frozenset({"skill_create", "skill_fork"})


async def _write_team(
    payload: "SkillsRequest", team: Optional[ResolvedTeam], context: AppContext
) -> Optional[ResolvedTeam]:
    """Target team of a team-scoped write: ``skill_team_id`` (membership
    checked) or the call's resolved team."""
    if payload.skill_scope == "team" and payload.skill_team_id:
        return await resolve_team_id(context, payload.skill_team_id)
    return team


def _team_id(team: Optional[ResolvedTeam]) -> Optional[str]:
    return team.id if team else None


def _team_scope_known(payload: "SkillsRequest", entity: Any) -> bool:
    """[D-21]: the target is known to be team-scoped only from the payload
    (skill_scope=team) or the response (scope=team, or a team on it)."""
    if payload.skill_scope == "team":
        return True
    if not isinstance(entity, Mapping):
        return False
    return entity.get("scope") == "team" or entity_team(entity) is not None


def _written(
    body: str,
    entity: Any,
    sent: Optional[ResolvedTeam],
    payload: "SkillsRequest",
    context: AppContext,
) -> Dict[str, Any]:
    """The response of a successful skill write: ``body`` with the line of
    the team the entity landed in ([BR-10], [D-21]). Writes that sent no
    team, and targets not known to be team-scoped, show none."""
    if sent is None or not _team_scope_known(payload, entity):
        return text(body)
    team = landing_team(entity, sent, context.user_teams or [])
    return with_team(text(body), team, rendered_team_line(entity))


class SkillsTool(Tool):
    name = "skills"
    description = """Manage Allye internal Skills including CRUD, personal GitHub draft imports, revision/history, and export workflows.

Available actions:
- `skill_create`, `skill_list`, `skill_resolve`, `skill_get`, `skill_list_grants`, `skill_grant`, `skill_revoke_grant`, `skill_update`, `skill_delete`
- `skill_fork`, `skill_fork_personal`, `skill_export`, `skill_export_merged` (explicit API-contract gap)
- `skill_import_github` (personal draft destination defined by the API DTO)
- `skill_import_personal` (personal-only draft import)
- `skill_import_personal_file` (validated personal file batch import)
- `skill_create_revision`, `skill_release_create`, `skill_release_publish`, `skill_release_deprecate`, `skill_release_revoke`, `skill_compatibility`, `skill_distribution_update`, `skill_distribution_rollback`, `skill_distribution_complete`, `skill_distribution_fail`, `skill_list_revisions`, `skill_submit_revision`, `skill_submit_for_review`, `skill_get_submission`, `skill_review_revision`, `skill_reopen_revision`
- `skill_approve_submission`, `skill_reject_submission`, `skill_get_submission_decision`

Common examples:
- List authorized internal skills: `{"action":"skill_list"}`
- Import personal GitHub drafts: `{"action":"skill_import_github","repo_url":"https://github.com/owner/repo","skill_scope":"personal","skill_paths":["SKILL.md"]}`
- Import personal drafts with the compatibility action: `{"action":"skill_import_personal","repo_url":"https://github.com/owner/repo"}`

Team scoping:
- Optional `team_id` can be sent in any request.
- If omitted, team-scoped writes (skill_scope=team without skill_team_id) and
  `skill_distribution_results` use your default team (team_set_default) or your
  only team; with several teams and no default they fail before any request.
- Other calls, including `skill_validate`, `skill_compatibility` and
  `skill_artifact_compatibility`, send no team unless `team_id` is given.
"""
    request_model = SkillsRequest

    def __init__(self, context: AppContext):
        self._context = context
        self._service = SkillService(context.api_client, context.logger)

    def schema(self) -> dict:
        """Expose action-specific schemas so personal forks have no shared target fields."""
        schema = super().schema()
        general = dict(schema["inputSchema"])
        general_properties = dict(general.get("properties", {}))
        action_schema = dict(general_properties.get("action", {}))
        action_schema["enum"] = [
            action
            for action in action_schema.get("enum", [])
            if action != "skill_fork_personal"
        ]
        general_properties["action"] = action_schema
        general["properties"] = general_properties
        schema["inputSchema"] = {
            "type": "object",
            "oneOf": [general, PersonalSkillForkRequest.model_json_schema()],
        }
        return schema

    async def execute(self, raw_arguments: dict, context: AppContext):
        if (raw_arguments or {}).get("action") == "skill_fork_personal":
            if (raw_arguments or {}).get("skill_scope") == "marketplace":
                return text(MARKETPLACE_RETIRED)
            payload = PersonalSkillForkRequest.model_validate(raw_arguments or {})
            return await self.run(payload, context)
        return await super().execute(raw_arguments, context)

    async def run(self, payload: ToolRequest, context: AppContext):
        payload = cast(SkillsRequest, payload)
        # Reads and the gate-exempt POST reads send only an explicit team
        # ([BR-11], ALY-27 [BR-02]). Writes and distribution results resolve
        # their team per call ([BR-02]): allye-api authorizes them against
        # X-Team-Id. Personal forks/imports and non-team-scope create/fork are
        # exempt (skillWriteMayOmitTeam).
        action = payload.action
        team_id = None if action == "skill_fork_personal" else payload.team_id
        team: Optional[ResolvedTeam] = None
        non_team_scope = action in _SCOPED_WRITES and payload.skill_scope != "team"
        if action in _TEAM_CALLS and not non_team_scope:
            explicit = payload.team_id or (
                payload.skill_team_id if payload.skill_scope == "team" else None
            )
            team = await resolve_team_id(context, explicit)
            team_id = team.id
        elif action in _EXEMPT_POSTS and payload.team_id:
            # [BR-03]: an explicit team keeps today's membership check.
            team = await resolve_team_id(context, payload.team_id)
            team_id = team.id
        # Successful writes echo their landing team through _written.
        return await self._run_action(payload, context, team_id, team)

    async def _run_action(
        self,
        payload: "SkillsRequest",
        context: AppContext,
        team_id: Optional[str],
        team: Optional[ResolvedTeam],
    ) -> Dict[str, Any]:
        action = payload.action
        if action == "skill_validate":
            if not payload.skill_package:
                return text("❌ Provide skill_package for skill_validate.")
            result = await self._service.skill_validate(
                payload.skill_package.model_dump(exclude_none=True), team_id=team_id
            )
            return text(str(result))

        if action == "skill_create":
            if not payload.skill_name:
                return text("❌ Provide skill_name to create the skill.")
            if not payload.skill_content:
                return text("❌ Provide skill_content to create the skill.")
            if not payload.skill_scope:
                return text(
                    "❌ Provide skill_scope to create the skill. "
                    "Values: personal, team, organization."
                )
            if (
                payload.skill_scope not in _INTERNAL_SKILL_SCOPES
                and payload.skill_scope != "marketplace"
            ):
                return text(
                    f"❌ Invalid skill_scope: '{payload.skill_scope}'\n\n"
                    f"Valid values are: {', '.join(sorted(_INTERNAL_SKILL_SCOPES))}"
                )
            if payload.skill_scope != "team" and payload.skill_team_id:
                return text("❌ Only team-scoped skills may provide skill_team_id.")
            write_team = await _write_team(payload, team, context)
            if not payload.skill_category:
                return text(
                    "❌ Provide skill_category to create the skill. "
                    "Values: frontend, backend, mobile, fullstack, devops, infrastructure, "
                    "architecture, code_review, testing, security, documentation, performance, other."
                )
            if payload.skill_category not in _ALLOWED_SKILL_CATEGORIES:
                return text(
                    f"❌ Invalid skill_category: '{payload.skill_category}'\n\n"
                    f"Valid values are: {', '.join(sorted(_ALLOWED_SKILL_CATEGORIES))}"
                )

            try:
                skill = await self._service.skill_create(
                    {
                        "scope": payload.skill_scope,
                        "name": payload.skill_name,
                        "slug": sanitize_null(payload.skill_slug),
                        "description": sanitize_null(payload.skill_description),
                        "content": normalize_markdown_newlines(payload.skill_content),
                        "category": payload.skill_category,
                        "canonical_package": (
                            payload.skill_package.model_dump(exclude_none=True)
                            if payload.skill_package
                            else None
                        ),
                    },
                    team_id=_team_id(write_team),
                )
            except McpHttpError:
                raise
            except AllyeApiError as error:
                response = _retirement_response(error)
                if response is not None:
                    return response
                raise
            return _written(
                _format_skill(skill, header="✅ Skill created"),
                skill,
                write_team,
                payload,
                context,
            )

        if action == "skill_list":
            if payload.skill_lifecycle and payload.skill_lifecycle != "approved":
                return text(
                    "❌ Internal skill_list only exposes approved/current lifecycle."
                )
            if payload.skill_scope == "marketplace":
                try:
                    await self._service.retired_marketplace_list(team_id=team_id)
                except McpHttpError:
                    raise
                except AllyeApiError as error:
                    response = _retirement_response(error)
                    if response is not None:
                        return response
                    raise
                raise RuntimeError(
                    "Retired marketplace API request unexpectedly succeeded"
                )
            if (
                payload.skill_scope
                and payload.skill_scope not in _INTERNAL_SKILL_SCOPES
            ):
                return text(
                    "❌ Invalid skill_scope for list. Use personal, team, or organization."
                )
            page = await self._service.skill_list(
                InternalSkillFilters(
                    scope=sanitize_null(payload.skill_scope),
                    category=sanitize_null(payload.skill_category),
                    ownerId=sanitize_null(payload.skill_owner_id),
                    lifecycle=sanitize_null(payload.skill_lifecycle),
                    runtime=sanitize_null(payload.skill_runtime),
                    query=sanitize_null(payload.query),
                    limit=payload.limit,
                    offset=payload.offset,
                    orderBy=payload.skill_order_by,
                ),
                team_id=team_id,
                # Internal skill_list is always the official library. Draft
                # workspace reads are not part of this action.
                officialOnly=True,
            )
            skills = page.get("data", [])
            if not skills:
                return text("🧠 No skills found.")
            total = page.get("total", len(skills))
            body = "\n\n".join(_format_skill(skill) for skill in skills)
            return text(f"🧠 **Skills ({len(skills)} of {total}):**\n\n{body}")

        if action == "skill_resolve":
            slug = payload.skill_slug
            if not slug:
                return text("❌ Provide skill_slug to resolve the skill.")
            resolution = await self._service.skill_resolve(slug, team_id=team_id)
            return text(_format_skill_resolution(resolution))

        if action == "skill_get":
            skill_id = payload.skill_id or payload.id
            if not skill_id:
                return text("❌ Provide skill_id or id to get the skill.")
            skill = await self._service.skill_get(skill_id, team_id=team_id)
            return text(
                _format_skill(skill, header="🧠 Skill details", show_content=True)
            )

        if action == "skill_list_grants":
            skill_id = payload.skill_id or payload.id
            if not skill_id:
                return text("❌ Provide skill_id or id to list editor grants.")
            grants = await self._service.skill_list_grants(skill_id, team_id=team_id)
            if not grants:
                return text("📝 No explicit editor grants found.")
            return text(
                "📝 **Editor grants:**\n\n"
                + "\n\n".join(_format_skill_grant(grant) for grant in grants)
            )

        if action in {"skill_grant", "skill_revoke_grant"}:
            skill_id = payload.skill_id or payload.id
            if not skill_id or not payload.subject_id:
                return text(
                    "❌ Provide skill_id and subject_id for this editor grant action."
                )
            grant = await (
                self._service.skill_grant(skill_id, payload.subject_id, team_id=team_id)
                if action == "skill_grant"
                else self._service.skill_revoke_grant(
                    skill_id, payload.subject_id, team_id=team_id
                )
            )
            header = (
                "✅ Editor access granted"
                if action == "skill_grant"
                else "✅ Editor access revoked"
            )
            return _written(
                _format_skill_grant(grant, header=header), grant, team, payload, context
            )

        if action in {"skill_archive", "skill_revoke"}:
            skill_id = payload.skill_id or payload.id
            if (
                not skill_id
                or not payload.lifecycle_reason
                or not payload.lifecycle_reason.strip()
            ):
                return text(
                    "❌ Provide skill_id and lifecycle_reason for this administrative transition."
                )
            transition = await (
                self._service.skill_archive(
                    skill_id, payload.lifecycle_reason.strip(), team_id=team_id
                )
                if action == "skill_archive"
                else self._service.skill_revoke(
                    skill_id, payload.lifecycle_reason.strip(), team_id=team_id
                )
            )
            return _written(
                _format_skill_lifecycle(
                    transition, header=f"✅ Skill {action.removeprefix('skill_')}d"
                ),
                transition,
                team,
                payload,
                context,
            )

        if action == "skill_get_lifecycle":
            skill_id = payload.skill_id or payload.id
            if not skill_id:
                return text("❌ Provide skill_id or id to get lifecycle history.")
            lifecycle_transition = await self._service.skill_get_lifecycle(
                skill_id, team_id=team_id
            )
            if lifecycle_transition is None:
                return text("📝 No administrative lifecycle event recorded.")
            return text(
                _format_skill_lifecycle(
                    lifecycle_transition, header="📝 Skill lifecycle"
                )
            )

        if action == "skill_update":
            skill_id = payload.skill_id or payload.id
            if not skill_id:
                return text("❌ Provide skill_id or id to update the skill.")
            skill = await self._service.skill_update(
                skill_id,
                {
                    "name": sanitize_null(payload.skill_name),
                    "description": sanitize_null(payload.skill_description),
                    "content": normalize_markdown_newlines(
                        sanitize_null(payload.skill_content)
                    ),
                    "is_active": payload.skill_is_active,
                    "category": sanitize_null(payload.skill_category),
                },
                team_id=team_id,
            )
            return _written(
                _format_skill(skill, header="✅ Skill updated"),
                skill,
                team,
                payload,
                context,
            )

        if action == "skill_delete":
            skill_id = payload.skill_id or payload.id
            if not skill_id:
                return text("❌ Provide skill_id or id to delete the skill.")
            await self._service.skill_delete(skill_id, team_id=team_id)
            return _written(
                f"🗑️ Skill {skill_id} removed.", None, team, payload, context
            )

        if action == "skill_fork":
            skill_id = payload.skill_id or payload.id
            if not skill_id:
                return text("❌ Provide skill_id or id to fork the skill.")
            if not payload.skill_scope:
                return text(
                    "❌ Provide skill_scope for the forked skill. "
                    "Values: personal, team, organization."
                )
            if (
                payload.skill_scope not in _INTERNAL_SKILL_SCOPES
                and payload.skill_scope != "marketplace"
            ):
                return text(
                    "❌ Invalid skill_scope for fork. Use personal, team, or organization."
                )
            if payload.skill_scope != "team" and payload.skill_team_id:
                return text("❌ Only team-scoped forks may provide skill_team_id.")
            write_team = await _write_team(payload, team, context)
            try:
                skill = await self._service.skill_fork(
                    skill_id,
                    {
                        "scope": payload.skill_scope,
                        "name": sanitize_null(payload.skill_name),
                        "slug": sanitize_null(payload.skill_slug),
                        "category": sanitize_null(payload.skill_category),
                    },
                    team_id=_team_id(write_team),
                )
            except McpHttpError:
                raise
            except AllyeApiError as error:
                response = _retirement_response(error)
                if response is not None:
                    return response
                raise
            return _written(
                _format_skill(skill, header="✅ Skill forked"),
                skill,
                write_team,
                payload,
                context,
            )

        if action == "skill_fork_personal":
            skill_id = payload.skill_id
            if not payload.source_release_id:
                return text(
                    "❌ Provide source_release_id to fork the skill from an approved/current release."
                )
            forked_skill = await self._service.skill_fork_personal(
                skill_id,
                payload.source_release_id,
                name=sanitize_null(payload.skill_name),
            )
            return text(_format_skill(forked_skill, header="✅ Personal skill forked"))

        if action == "skill_export":
            skill_id = payload.skill_id or payload.id
            if not skill_id:
                return text("❌ Provide skill_id or id to export the skill.")
            if not payload.skill_export_format:
                return text(
                    "❌ Provide skill_export_format. "
                    "Values: cursor, claude, copilot, windsurf."
                )
            if payload.skill_export_format not in _ALLOWED_EXPORT_FORMATS:
                return text(
                    f"❌ Invalid skill_export_format: '{payload.skill_export_format}'\n\n"
                    f"Valid values are: {', '.join(sorted(_ALLOWED_EXPORT_FORMATS))}"
                )
            content = await self._service.skill_export(
                skill_id,
                payload.skill_export_format,
                team_id=team_id,
            )
            return text(
                f"📤 **Export ({payload.skill_export_format}):**\n\n```\n{content}\n```"
            )

        if action == "skill_import_github":
            if not payload.repo_url:
                return text("❌ Provide repo_url to import skills from GitHub.")
            scope = payload.skill_scope or "personal"
            if scope != "personal" and scope != "marketplace":
                return text(
                    "❌ The API GitHub import endpoint currently accepts personal "
                    "draft scope only."
                )
            if payload.skill_team_id:
                return text(
                    "❌ Personal GitHub imports do not accept a team destination."
                )
            try:
                imported_skills = await self._service.skill_import_github(
                    payload.repo_url,
                    scope=scope,
                    paths=payload.skill_paths,
                    team_id=None,
                )
            except McpHttpError:
                raise
            except AllyeApiError as error:
                response = _retirement_response(error)
                if response is not None:
                    return response
                raise
            if not imported_skills:
                return text("✅ No skill drafts were imported from GitHub.")
            body = "\n\n".join(_format_skill(skill) for skill in imported_skills)
            return text(
                f"✅ **GitHub skill drafts imported ({len(imported_skills)}):**\n\n{body}"
            )

        if action == "skill_import_personal":
            if payload.skill_scope == "marketplace":
                return text(MARKETPLACE_RETIRED)
            if not payload.repo_url:
                return text(
                    "❌ Provide repo_url to import a personal skill from GitHub."
                )
            if payload.skill_scope and payload.skill_scope != "personal":
                return text(
                    "❌ Personal imports always use personal scope and start as drafts."
                )
            if payload.skill_team_id:
                return text("❌ Personal imports do not accept a team destination.")
            personal_skills = await self._service.skill_import_personal(
                payload.repo_url,
                paths=payload.skill_paths,
                source_branch=payload.skill_source_branch,
            )
            if not personal_skills:
                return text("✅ No personal skill drafts were imported from GitHub.")
            body = "\n\n".join(_format_skill(skill) for skill in personal_skills)
            return text(
                f"✅ **Personal skill drafts imported from GitHub ({len(personal_skills)}):**\n\n{body}"
            )

        if action == "skill_import_personal_file":
            if payload.skill_scope == "marketplace":
                return text(MARKETPLACE_RETIRED)
            if not payload.skill_files:
                return text(
                    "❌ Provide skill_files with path and content for personal import."
                )
            file_skills = await self._service.skill_import_personal_file(
                [file.model_dump(exclude_none=True) for file in payload.skill_files]
            )
            if not file_skills:
                return text("✅ No personal skill drafts were imported from files.")
            body = "\n\n".join(_format_skill(skill) for skill in file_skills)
            return text(
                f"✅ **Personal skill drafts imported from files ({len(file_skills)}):**\n\n{body}"
            )

        if action == "skill_release_create":
            skill_id = payload.skill_id or payload.id
            if not skill_id or not payload.skill_content:
                return text(
                    "❌ Provide skill_id and skill_content to create a draft release."
                )
            release = await self._service.skill_release_create(
                skill_id,
                {
                    "content": normalize_markdown_newlines(payload.skill_content),
                    "name": payload.skill_name,
                    "description": payload.skill_description,
                },
                team_id=team_id,
            )
            return _written(
                _format_skill_release(release, header="✅ Draft release created"),
                release,
                team,
                payload,
                context,
            )

        if action == "skill_release_publish":
            skill_id = payload.skill_id or payload.id
            if (
                not skill_id
                or not payload.release_id
                or not payload.release_version
                or not payload.release_changelog
            ):
                return text(
                    "❌ Provide skill_id, release_id, release_version, and release_changelog to publish a release."
                )
            release = await self._service.skill_release_publish(
                skill_id,
                release_id=payload.release_id,
                version=payload.release_version,
                changelog=payload.release_changelog,
                team_id=team_id,
            )
            return _written(
                _format_skill_release(release, header="✅ Skill release published"),
                release,
                team,
                payload,
                context,
            )

        if action in {"skill_release_deprecate", "skill_release_revoke"}:
            skill_id = payload.skill_id or payload.id
            if (
                not skill_id
                or not payload.release_id
                or not payload.lifecycle_reason
                or not payload.lifecycle_reason.strip()
            ):
                return text(
                    "❌ Provide skill_id, release_id, and lifecycle_reason for this release transition."
                )
            release = await (
                self._service.skill_release_deprecate(
                    skill_id,
                    payload.release_id,
                    payload.lifecycle_reason.strip(),
                    team_id=team_id,
                )
                if action == "skill_release_deprecate"
                else self._service.skill_release_revoke(
                    skill_id,
                    payload.release_id,
                    payload.lifecycle_reason.strip(),
                    team_id=team_id,
                )
            )
            return _written(
                _format_skill_release(
                    release,
                    header=f"✅ Skill release {action.removeprefix('skill_release_')}d",
                ),
                release,
                team,
                payload,
                context,
            )

        if action == "skill_release_list":
            skill_id = payload.skill_id or payload.id
            if not skill_id:
                return text("❌ Provide skill_id or id to list release history.")
            release_page = await self._service.skill_release_list(
                skill_id,
                status=payload.skill_lifecycle,
                limit=payload.limit,
                offset=payload.offset,
                team_id=team_id,
            )
            releases = release_page.get("data")
            if not isinstance(releases, list):
                raise ValueError("Invalid release history response from API")
            if not releases:
                return text(
                    f"🧠 No releases found. Total: {release_page.get('total', 0)}"
                )
            body = "\n\n".join(
                _format_skill_release(release)
                for release in releases
                if isinstance(release, dict)
            )
            return text(
                f"🧠 **Skill release history** · Total: {release_page.get('total', len(releases))} · Limit: {release_page.get('limit', payload.limit)} · Offset: {release_page.get('offset', payload.offset)}\n\n{body}"
            )

        if action == "skill_release_get":
            skill_id = payload.skill_id or payload.id
            if not skill_id or not payload.release_id:
                return text(
                    "❌ Provide both skill_id and release_id to get one exact release."
                )
            release = await self._service.skill_release_get(
                skill_id,
                payload.release_id,
                include_content=bool(payload.release_include_content),
                team_id=team_id,
            )
            return text(
                _format_skill_release(
                    release,
                    header="🧠 Skill release",
                    show_content=bool(payload.release_include_content),
                )
            )

        if action == "skill_artifact_compatibility":
            skill_id = payload.skill_id or payload.id
            if (
                not all(
                    [
                        skill_id,
                        payload.release_id,
                        payload.canonical_hash,
                        payload.skill_runtime,
                        payload.contract_version,
                    ]
                )
                or payload.allow_experimental is None
            ):
                return text(
                    "❌ Provide skill_id, release_id, canonical_hash, runtime, contract_version, allow_experimental for skill_artifact_compatibility."
                )
            artifact = await self._service.skill_artifact_compatibility(
                str(skill_id),
                str(payload.release_id),
                canonical_hash=str(payload.canonical_hash),
                runtime=str(payload.skill_runtime),
                contract_version=str(payload.contract_version),
                allow_experimental=bool(payload.allow_experimental),
                team_id=team_id,
            )
            # Stable JSON transport: Plugin consumers parse this exact API payload.
            return text(json.dumps(artifact, sort_keys=True, separators=(",", ":")))

        if action == "skill_compatibility":
            skill_id = payload.skill_id or payload.id
            required = {
                "skill_id": skill_id,
                "release_id": payload.release_id,
                "canonical_hash": payload.canonical_hash,
                "runtime": payload.skill_runtime,
                "contract_version": payload.contract_version,
                "allow_experimental": payload.allow_experimental,
            }
            missing = [
                name for name, value in required.items() if value is None or value == ""
            ]
            if missing:
                return text(
                    "❌ Provide " + ", ".join(missing) + " for skill_compatibility."
                )
            decision = await self._service.skill_compatibility(
                str(skill_id),
                str(payload.release_id),
                canonical_hash=str(payload.canonical_hash),
                runtime=str(payload.skill_runtime),
                contract_version=str(payload.contract_version),
                allow_experimental=bool(payload.allow_experimental),
                team_id=team_id,
            )
            return text(
                _format_skill_compatibility(decision, header="🧭 Skill compatibility")
            )

        if action == "skill_distribution_export":
            skill_id = payload.skill_id or payload.id
            if (
                not skill_id
                or not payload.release_id
                or not payload.distribution_runtime
                or not payload.runtime_version
                or payload.allow_experimental is None
                or not payload.target
                or not payload.idempotency_key
            ):
                return text(
                    "❌ Provide skill_id, release_id, runtime, runtime_version, allow_experimental, target, and idempotency_key for skill_distribution_export."
                )
            result = await self._service.skill_distribution_export(
                str(skill_id),
                release_id=str(payload.release_id),
                runtime=str(payload.distribution_runtime),
                runtime_version=payload.runtime_version,
                allow_experimental=payload.allow_experimental,
                target=payload.target,
                idempotency_key=payload.idempotency_key,
                team_id=team_id,
            )
            return _written(
                _format_skill_distribution(result, header="📤 Claude skill export"),
                result,
                team,
                payload,
                context,
            )

        if action == "skill_distribution_request":
            skill_id = payload.skill_id or payload.id
            if (
                not skill_id
                or not payload.release_id
                or not payload.distribution_runtime
                or not payload.runtime_version
                or payload.allow_experimental is None
                or not payload.target
                or not payload.idempotency_key
            ):
                return text(
                    "❌ Provide skill_id, release_id, runtime, runtime_version, allow_experimental, target, and idempotency_key for skill_distribution_request."
                )
            result = await self._service.skill_distribution_request(
                str(skill_id),
                {
                    "releaseId": str(payload.release_id),
                    "runtime": str(payload.distribution_runtime),
                    "runtimeVersion": payload.runtime_version,
                    "allowExperimental": payload.allow_experimental,
                    "target": payload.target,
                    "idempotencyKey": payload.idempotency_key,
                },
                team_id=team_id,
            )
            return _written(
                _format_skill_distribution(
                    result, header="📝 Skill distribution request"
                ),
                result,
                team,
                payload,
                context,
            )

        if action == "skill_distribution_results":
            skill_id = payload.skill_id or payload.id
            if not skill_id or not payload.distribution_ids:
                return text(
                    "❌ Provide skill_id and distribution_ids for skill_distribution_results."
                )
            result = await self._service.skill_distribution_results(
                str(skill_id), list(payload.distribution_ids), team_id=team_id
            )
            items = result.get("items", [])
            api_items = [item for item in items if isinstance(item, dict)]
            aggregate = result.get("aggregate", "unknown")
            formatted_items = [
                _format_skill_distribution(
                    item, header=f"Runtime result: {item.get('runtime', 'unknown')}"
                )
                for item in api_items
            ]
            return text(
                "📝 Multi-runtime skill distribution results\n"
                + "Aggregate: "
                + aggregate
                + (
                    "\n\n" + "\n\n".join(formatted_items)
                    if formatted_items
                    else "\nNo runtime results returned."
                )
            )

        if action == "skill_distribution_remove":
            skill_id = payload.skill_id or payload.id
            if (
                not skill_id
                or not payload.release_id
                or not payload.distribution_runtime
                or not payload.target
                or not payload.idempotency_key
            ):
                return text(
                    "❌ Provide skill_id, release_id, runtime, target, and idempotency_key for skill_distribution_remove."
                )
            result = await self._service.skill_distribution_remove(
                str(skill_id),
                {
                    "releaseId": str(payload.release_id),
                    "runtime": str(payload.distribution_runtime),
                    "target": payload.target,
                    "idempotencyKey": payload.idempotency_key,
                },
                team_id=team_id,
            )
            return _written(
                _format_skill_distribution(
                    result, header="📝 Skill distribution remove"
                ),
                result,
                team,
                payload,
                context,
            )

        if action == "skill_distribution_update":
            required = {
                "skill_id": payload.skill_id or payload.id,
                "release_id": payload.release_id,
                "runtime": payload.distribution_runtime,
                "runtime_version": payload.runtime_version,
                "allow_experimental": payload.allow_experimental,
                "target": payload.target,
                "base_release_id": payload.base_release_id,
                "observed_hash": payload.observed_hash,
                "idempotency_key": payload.idempotency_key,
            }
            missing = [
                name for name, value in required.items() if value is None or value == ""
            ]
            if missing:
                return text(
                    "❌ Provide "
                    + ", ".join(missing)
                    + " for skill_distribution_update."
                )
            distribution = await self._service.skill_distribution_update(
                str(required["skill_id"]),
                release_id=str(required["release_id"]),
                runtime=str(required["runtime"]),
                runtime_version=str(required["runtime_version"]),
                allow_experimental=bool(required["allow_experimental"]),
                target=str(required["target"]),
                base_release_id=str(required["base_release_id"]),
                observed_hash=str(required["observed_hash"]),
                idempotency_key=str(required["idempotency_key"]),
                team_id=team_id,
            )
            return _written(
                _format_skill_distribution(
                    distribution, header="📝 Skill distribution"
                ),
                distribution,
                team,
                payload,
                context,
            )

        if action == "skill_distribution_rollback":
            required = {
                "skill_id": payload.skill_id or payload.id,
                "target_release_id": payload.target_release_id,
                "runtime": payload.distribution_runtime,
                "runtime_version": payload.runtime_version,
                "allow_experimental": payload.allow_experimental,
                "target": payload.target,
                "observed_hash": payload.observed_hash,
                "idempotency_key": payload.idempotency_key,
            }
            missing = [
                name for name, value in required.items() if value is None or value == ""
            ]
            if missing:
                return text(
                    "❌ Provide "
                    + ", ".join(missing)
                    + " for skill_distribution_rollback."
                )
            distribution = await self._service.skill_distribution_rollback(
                str(required["skill_id"]),
                target_release_id=str(required["target_release_id"]),
                runtime=str(required["runtime"]),
                runtime_version=str(required["runtime_version"]),
                allow_experimental=bool(required["allow_experimental"]),
                target=str(required["target"]),
                observed_hash=str(required["observed_hash"]),
                idempotency_key=str(required["idempotency_key"]),
                reason=sanitize_null(payload.rollback_reason),
                team_id=team_id,
            )
            return _written(
                _format_skill_distribution(
                    distribution, header="📝 Skill distribution rollback"
                ),
                distribution,
                team,
                payload,
                context,
            )

        if action == "skill_distribution_complete":
            skill_id = payload.skill_id or payload.id
            if (
                not skill_id
                or not payload.distribution_id
                or not payload.observed_hash
                or not payload.runtime_version
                or not payload.verified_at
            ):
                return text(
                    "❌ Provide skill_id, distribution_id, observed_hash, runtime_version, and verified_at for skill_distribution_complete."
                )
            distribution = await self._service.skill_distribution_complete(
                skill_id,
                payload.distribution_id,
                observed_hash=payload.observed_hash,
                runtime_version=payload.runtime_version,
                verified_at=payload.verified_at,
                team_id=team_id,
            )
            return _written(
                _format_skill_distribution(
                    distribution, header="📝 Skill distribution completion"
                ),
                distribution,
                team,
                payload,
                context,
            )

        if action == "skill_distribution_fail":
            skill_id = payload.skill_id or payload.id
            if (
                not skill_id
                or not payload.distribution_id
                or not payload.failure_code
                or not payload.failure_message
            ):
                return text(
                    "❌ Provide skill_id, distribution_id, failure_code, and failure_message for skill_distribution_fail."
                )
            distribution = await self._service.skill_distribution_fail(
                skill_id,
                payload.distribution_id,
                code=payload.failure_code,
                message=payload.failure_message,
                team_id=team_id,
            )
            return _written(
                _format_skill_distribution(
                    distribution, header="📝 Skill distribution failure"
                ),
                distribution,
                team,
                payload,
                context,
            )

        if action == "skill_create_revision":
            skill_id = payload.skill_id or payload.id
            if not skill_id or not payload.skill_content:
                return text(
                    "❌ Provide skill_id and skill_content to create a draft revision."
                )
            revision = await self._service.skill_create_revision(
                skill_id,
                {
                    "content": normalize_markdown_newlines(payload.skill_content),
                    "name": payload.skill_name,
                    "description": payload.skill_description,
                },
                team_id=team_id,
            )
            return _written(
                _format_skill(revision, header="✅ Draft revision created"),
                revision,
                team,
                payload,
                context,
            )

        if action == "skill_list_revisions":
            skill_id = payload.skill_id or payload.id
            if not skill_id:
                return text("❌ Provide skill_id or id to list revisions.")
            revisions = await self._service.skill_list_revisions(
                skill_id, team_id=team_id
            )
            if not revisions:
                return text("🧠 No revisions found.")
            return text(
                "🧠 **Skill revisions:**\n\n"
                + "\n\n".join(_format_skill(r) for r in revisions)
            )

        if action == "skill_submit_revision":
            skill_id = payload.skill_id or payload.id
            if not skill_id or not payload.revision_id:
                return text("❌ Provide skill_id and revision_id to submit a revision.")
            revision = await self._service.skill_submit_revision(
                skill_id, payload.revision_id, team_id=team_id
            )
            return _written(
                _format_skill(revision, header="✅ Revision submitted for review"),
                revision,
                team,
                payload,
                context,
            )

        if action == "skill_submit_for_review":
            skill_id = payload.skill_id or payload.id
            if not skill_id or not payload.revision_id:
                return text(
                    "❌ Provide skill_id and revision_id to submit a draft for review."
                )
            if payload.skill_scope not in {"team", "organization"}:
                return text(
                    "❌ Provide skill_scope as team or organization for review submission."
                )
            if not payload.submission_tenant_id:
                return text("❌ Provide tenant_id for the review submission.")
            submission_team = (
                await _write_team(payload, team, context)
                if payload.skill_scope == "team"
                else None
            )
            submission = await self._service.skill_submit_for_review(
                skill_id,
                revision_id=payload.revision_id,
                scope=payload.skill_scope,
                tenant_id=payload.submission_tenant_id,
                skill_team_id=_team_id(submission_team),
                comment=sanitize_null(payload.submission_comment),
                team_id=team_id,
            )
            return _written(
                _format_skill_submission(
                    submission, header="✅ Skill submitted for review"
                ),
                submission,
                submission_team or team,
                payload,
                context,
            )

        if action == "skill_get_submission":
            skill_id = payload.skill_id or payload.id
            if not skill_id or not payload.submission_id:
                return text(
                    "❌ Provide skill_id and submission_id to get a submission."
                )
            submission = await self._service.skill_get_submission(
                skill_id, payload.submission_id, team_id=team_id
            )
            return text(
                _format_skill_submission(
                    submission, header="📝 Skill submission details"
                )
            )

        if action in {"skill_approve_submission", "skill_reject_submission"}:
            if not payload.submission_id:
                return text("❌ Provide submission_id to decide a submission.")
            comment = sanitize_null(payload.decision_comment)
            if not comment or not str(comment).strip():
                return text(
                    "❌ Provide decision_comment with the decision justification."
                )
            decision_value = (
                "approved" if action == "skill_approve_submission" else "rejected"
            )
            submission_decision = await self._service.skill_decide_submission(
                payload.submission_id,
                decision=decision_value,
                comment=str(comment).strip(),
                version=(
                    sanitize_null(payload.decision_version)
                    if decision_value == "approved"
                    else None
                ),
                team_id=team_id,
            )
            header = (
                "✅ Submission approved"
                if decision_value == "approved"
                else "🚫 Submission rejected"
            )
            return _written(
                _format_skill_decision(submission_decision, header=header),
                submission_decision,
                team,
                payload,
                context,
            )

        if action == "skill_get_submission_decision":
            skill_id = payload.skill_id or payload.id
            if not skill_id or not payload.submission_id:
                return text(
                    "❌ Provide skill_id and submission_id to get a submission decision."
                )
            submission_decision = await self._service.skill_get_submission_decision(
                skill_id, payload.submission_id, team_id=team_id
            )
            return text(
                _format_skill_decision(
                    submission_decision, header="📝 Submission decision"
                )
            )

        if action == "skill_review_revision":
            skill_id = payload.skill_id or payload.id
            if (
                not skill_id
                or not payload.revision_id
                or payload.review_decision not in {"approve", "reject"}
            ):
                return text(
                    "❌ Provide skill_id, revision_id and review_decision (approve or reject)."
                )
            result = await self._service.skill_review_revision(
                skill_id,
                payload.revision_id,
                {"decision": payload.review_decision, "reason": payload.review_reason},
                team_id=team_id,
            )
            return _written(
                _format_skill(
                    result.get("revision", result), header="✅ Revision reviewed"
                ),
                result.get("revision", result),
                team,
                payload,
                context,
            )

        if action == "skill_reopen_revision":
            skill_id = payload.skill_id or payload.id
            if not skill_id or not payload.revision_id:
                return text(
                    "❌ Provide skill_id and revision_id to reopen a rejected revision."
                )
            revision = await self._service.skill_reopen_revision(
                skill_id, payload.revision_id, team_id=team_id
            )
            return _written(
                _format_skill(
                    revision, header="✅ Rejected revision reopened as draft"
                ),
                revision,
                team,
                payload,
                context,
            )

        if action == "skill_export_merged":
            return text(
                "❌ skill_export_merged is unavailable: the API merged export endpoint "
                "does not accept selected skill IDs. Use skill_export for one "
                "API-authorized skill at a time."
            )

        return text(
            "❌ Unsupported skill action.\n\nChoose one of the values:\n"
            + "\n".join(f"- `{value}`" for value in _skill_action_choices())
        )


__all__ = ["SkillsTool", "SkillsAction", "SkillsRequest"]
