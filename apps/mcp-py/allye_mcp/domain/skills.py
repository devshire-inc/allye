# SPDX-License-Identifier: Elastic-2.0

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, List, Literal, Optional, TypedDict, cast

from pydantic import AliasChoices, BaseModel, ConfigDict, Field

from allye_mcp.domain._service_base import ServiceBase, _strip_none


class SkillPerson(TypedDict, total=False):
    id: str
    name: str
    email: str


class SkillContainer(TypedDict, total=False):
    id: str
    name: str
    type: str


class SkillOrigin(TypedDict, total=False):
    type: str
    kind: str
    repository: str
    path: str
    branch: str
    commit: str
    url: str


class SkillRelease(TypedDict, total=False):
    """Wire projection from the API; release_id is SkillRevision.id."""

    release_id: str
    skill_id: str
    version: str
    content_hash: str
    canonical_hash: Optional[str]
    origin: Optional[Dict[str, object]]
    license: Optional[str]
    compatibility: Optional[Dict[str, object]]
    container: Optional[SkillContainer]
    status: str
    author_id: str


class SourceRelease(TypedDict, total=False):
    id: str
    version: str
    contentDigest: str
    content_digest: str


class PersonalForkResource(TypedDict, total=False):
    id: str
    name: str
    scope: str
    version: str
    lifecycle: Dict[str, object]
    lifecycle_status: str
    lifecycleStatus: str
    status: str
    forked_from: Dict[str, object]
    forkedFrom: Dict[str, object]
    source_release: SourceRelease
    sourceRelease: SourceRelease
    owner: SkillContainer
    content_digest: str
    contentDigest: str


class SkillRevision(TypedDict, total=False):
    id: str
    revision_id: str
    revisionId: str
    name: str
    version: str
    status: str
    lifecycle_status: str
    is_current: bool
    origin: SkillOrigin
    supported_agents: List[str]
    supportedAgents: List[str]
    description: str
    content: str
    category: str
    author: SkillPerson
    author_id: str
    created_at: str
    createdAt: str
    updated_at: str
    updatedAt: str


class SkillMaintainer(TypedDict, total=False):
    id: str
    name: str
    email: str
    user: SkillPerson


class SkillGrant(TypedDict, total=False):
    """Explicit editor grant transported through the maintainers compatibility route."""

    id: str
    skill_id: str
    user_id: str
    subject_id: str
    container_id: str
    role: Literal["editor"]
    elevated_action: Literal["skills:manage"]
    granted_by: str
    granted_at: str
    created_at: str
    revoked_by: Optional[str]
    revoked_at: Optional[str]
    code: str


class SkillResource(TypedDict, total=False):
    id: str
    name: str
    scope: str
    version: str
    category: str
    description: str
    content: str
    lifecycle_status: str
    status: str
    lifecycle: Dict[str, object]
    revision_id: str
    revisionId: str
    revision: SkillRevision
    is_current: bool
    isCurrent: bool
    approved_revision_id: str
    origin: SkillOrigin
    origin_kind: str
    release: SkillRelease
    author: SkillPerson
    author_id: str
    authorId: str
    owner: SkillContainer
    container: SkillContainer
    maintainers: List[SkillMaintainer]
    maintainer_grants: List[SkillMaintainer]
    supported_agents: List[str]
    supportedAgents: List[str]
    supported_runtimes: List[str]
    supportedRuntimes: List[str]
    team: SkillContainer
    tenant: SkillContainer
    team_id: str
    tenant_id: str
    forked_from: Dict[str, object]
    forkedFrom: Dict[str, object]
    source_release: SourceRelease
    sourceRelease: SourceRelease
    is_active: bool
    capabilities: Dict[str, bool]
    updated_at: str
    updatedAt: str


class SkillPage(TypedDict, total=False):
    """Typed envelope accepted from the skills API when pagination is wrapped."""

    data: List[SkillResource]
    items: List[SkillResource]
    total: int
    limit: int
    offset: int


class SkillSubmission(TypedDict, total=False):
    submission_id: str
    skill_id: str
    revision_id: str
    version: str
    author_id: str
    submitter_id: str
    owner_id: str
    tenant_id: str
    team_id: Optional[str]
    scope: Literal["team", "organization"]
    content_digest: str
    content: str
    submitted_at: str
    decided_at: Optional[str]
    decided_by: Optional[str]
    comment: Optional[str]
    decision_comment: Optional[str]
    status: Literal["pending", "approved", "rejected"]


class SkillDecisionRelease(TypedDict, total=False):
    release_id: str
    version: str
    published_at: str


class ReviewDecision(TypedDict, total=False):
    """Recorded submission decision; release is None for rejections."""

    submission_id: str
    skill_id: str
    revision_id: str
    submission: SkillSubmission
    author_id: str
    decider_id: str
    decided_at: str
    decision: Literal["approve", "reject"]
    result: Literal["approved", "rejected"]
    comment: str
    release_id: Optional[str]
    version: str
    published_at: Optional[str]
    release: Optional[SkillDecisionRelease]


InternalSkillScope = Literal["personal", "team", "organization"]
InternalSkillCategory = Literal[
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
# Public MCP lifecycle vocabulary; `published` is translated to API persistence `approved` only at transport.
InternalSkillLifecycle = Literal[
    "draft", "in_review", "published", "rejected", "archived", "revoked", "approved"
]
InternalSkillOrderBy = Literal["updated_at"]


def _skill_resources(value: object) -> List[SkillResource]:
    if not isinstance(value, list):
        return []
    return [cast(SkillResource, item) for item in value if isinstance(item, dict)]


def _skill_page(value: object, filters: "InternalSkillFilters") -> SkillPage:
    if isinstance(value, list):
        data = _skill_resources(value)
        return {
            "data": data,
            "total": len(data),
            "limit": filters.limit,
            "offset": filters.offset,
        }
    if not isinstance(value, dict):
        return {
            "data": [],
            "total": 0,
            "limit": filters.limit,
            "offset": filters.offset,
        }

    raw_items: object = value.get("data")
    if not isinstance(raw_items, list):
        raw_items = value.get("items")
    data = _skill_resources(raw_items)
    raw_total = value.get("total")
    raw_limit = value.get("limit")
    raw_offset = value.get("offset")
    return {
        "data": data,
        "total": raw_total if isinstance(raw_total, int) else len(data),
        "limit": raw_limit if isinstance(raw_limit, int) else filters.limit,
        "offset": raw_offset if isinstance(raw_offset, int) else filters.offset,
    }


def _require_personal_fork_resource(value: object) -> PersonalForkResource:
    if not isinstance(value, dict) or not value:
        raise ValueError(
            "Invalid personal skill fork response: expected a non-empty resource"
        )

    source_release = value.get("sourceRelease") or value.get("source_release")
    if not isinstance(source_release, dict):
        raise ValueError(
            "Invalid personal skill fork response: sourceRelease is required"
        )
    if not all(
        isinstance(source_release.get(key), str) and source_release.get(key)
        for key in ("id", "version")
    ) or not (
        (
            isinstance(source_release.get("contentDigest"), str)
            and bool(source_release.get("contentDigest"))
        )
        or (
            isinstance(source_release.get("content_digest"), str)
            and bool(source_release.get("content_digest"))
        )
    ):
        raise ValueError(
            "Invalid personal skill fork response: sourceRelease is incomplete"
        )

    forked_from = value.get("forkedFrom") or value.get("forked_from")
    if (
        not isinstance(forked_from, dict)
        or not isinstance(forked_from.get("id"), str)
        or not forked_from.get("id")
    ):
        raise ValueError("Invalid personal skill fork response: forkedFrom is required")

    owner = value.get("owner")
    if (
        not isinstance(owner, dict)
        or owner.get("type") != "personal"
        or not isinstance(owner.get("id"), str)
        or not owner.get("id")
    ):
        raise ValueError(
            "Invalid personal skill fork response: personal owner is required"
        )

    lifecycle = value.get("lifecycle")
    lifecycle_status = (
        (lifecycle.get("status") if isinstance(lifecycle, dict) else None)
        or value.get("lifecycle_status")
        or value.get("lifecycleStatus")
        or value.get("status")
    )
    if lifecycle_status != "draft":
        raise ValueError(
            "Invalid personal skill fork response: draft lifecycle is required"
        )
    if value.get("scope") != "personal":
        raise ValueError(
            "Invalid personal skill fork response: personal scope is required"
        )
    if not isinstance(value.get("version"), str) or not value.get("version"):
        raise ValueError("Invalid personal skill fork response: version is required")

    return cast(PersonalForkResource, value)


class InternalSkillFilters(BaseModel):
    """Canonical filters for the authorized internal skills API."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    scope: Optional[InternalSkillScope] = None
    category: Optional[InternalSkillCategory] = None
    ownerId: Optional[str] = Field(
        default=None,
        validation_alias=AliasChoices("ownerId", "owner_id", "owner"),
        serialization_alias="ownerId",
    )
    lifecycle: Optional[InternalSkillLifecycle] = Field(
        default=None,
        validation_alias=AliasChoices("lifecycle", "status"),
        serialization_alias="lifecycle",
    )
    runtime: Optional[str] = Field(default=None, min_length=1, max_length=100)
    query: Optional[str] = Field(default=None, max_length=500)
    limit: int = Field(default=20, ge=1, le=100)
    offset: int = Field(default=0, ge=0)
    orderBy: Optional[InternalSkillOrderBy] = Field(
        default=None,
        validation_alias=AliasChoices("orderBy", "order_by"),
        serialization_alias="orderBy",
    )

    @property
    def owner_id(self) -> Optional[str]:
        return self.ownerId

    def to_api_params(self) -> Dict[str, str | int | bool]:
        params: Dict[str, str | int | bool] = {}
        values = (
            ("scope", self.scope),
            ("category", self.category),
            ("ownerId", self.ownerId),
            ("lifecycle", self.lifecycle),
            ("runtime", self.runtime),
            ("query", self.query),
            ("limit", self.limit),
            ("offset", self.offset),
            ("orderBy", self.orderBy),
        )
        for key, value in values:
            if value is not None and value != "":
                params[key] = value
        return params


@dataclass(slots=True)
class SkillService(ServiceBase):
    api: Any
    logger: Any

    async def skill_validate(
        self, payload: Dict[str, Any], *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        """Forward the canonical package unchanged; API owns validation policy."""
        return await self._call_dict(
            self.api.validate_skill_package, payload, team_id=team_id
        )

    async def skill_create(
        self, payload: Dict[str, Any], *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.create_skill, _strip_none(payload), team_id=team_id
        )

    async def skill_list(
        self,
        filters: Optional[InternalSkillFilters] = None,
        *,
        team_id: Optional[str] = None,
        **legacy_filters: object,
    ) -> SkillPage:
        """List the API-authorized internal skills without local policy checks.

        The API page envelope is preserved so callers retain server totals and
        pagination metadata. Authorization remains exclusively server-side.
        """
        official_value = legacy_filters.pop("officialOnly", None)
        if official_value is not None and not isinstance(official_value, bool):
            raise TypeError("officialOnly must be a boolean")
        if filters is None:
            filters = InternalSkillFilters(**legacy_filters)
        elif legacy_filters:
            filters = InternalSkillFilters(
                **{**filters.to_api_params(), **legacy_filters}
            )

        params = filters.to_api_params()
        if official_value is not None:
            params["officialOnly"] = official_value
        result: object = await self._call(
            self.api.list_skills, team_id=team_id, **params
        )
        return _skill_page(result, filters)

    async def skill_library_list(
        self,
        filters: Optional[InternalSkillFilters] = None,
        *,
        team_id: Optional[str] = None,
    ) -> SkillPage:
        """List the latest authorized document for the simple Skills library."""
        selected_filters = filters or InternalSkillFilters()
        result: object = await self._call(
            self.api.list_library_skills,
            team_id=team_id,
            **selected_filters.to_api_params(),
        )
        return _skill_page(result, selected_filters)

    async def retired_marketplace_list(
        self, *, team_id: Optional[str] = None
    ) -> SkillPage:
        """Relay the retired scope to the API-owned compatibility boundary."""
        return cast(
            SkillPage,
            await self._call(
                self.api.list_skills,
                team_id=team_id,
                scope="marketplace",
                limit=20,
                offset=0,
                officialOnly=True,
            ),
        )

    async def skill_get(
        self, skill_id: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        return await self._call_dict(self.api.get_skill, skill_id, team_id=team_id)

    async def skill_resolve(
        self, slug: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        return await self._call_dict(self.api.resolve_skill, slug, team_id=team_id)

    async def skill_list_grants(
        self, skill_id: str, *, team_id: Optional[str] = None
    ) -> List[SkillGrant]:
        return cast(
            List[SkillGrant],
            await self._call_list(
                self.api.list_skill_grants, skill_id, team_id=team_id
            ),
        )

    async def skill_grant(
        self, skill_id: str, subject_id: str, *, team_id: Optional[str] = None
    ) -> SkillGrant:
        return cast(
            SkillGrant,
            await self._call_dict(
                self.api.grant_skill, skill_id, subject_id, team_id=team_id
            ),
        )

    async def skill_revoke_grant(
        self, skill_id: str, subject_id: str, *, team_id: Optional[str] = None
    ) -> SkillGrant:
        return cast(
            SkillGrant,
            await self._call_dict(
                self.api.revoke_skill_grant, skill_id, subject_id, team_id=team_id
            ),
        )

    async def skill_archive(
        self, skill_id: str, reason: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.archive_skill, skill_id, reason, team_id=team_id
        )

    async def skill_revoke(
        self, skill_id: str, reason: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.revoke_skill, skill_id, reason, team_id=team_id
        )

    async def skill_get_lifecycle(
        self, skill_id: str, *, team_id: Optional[str] = None
    ) -> Optional[Dict[str, Any]]:
        result = await self._call(
            self.api.get_skill_lifecycle, skill_id, team_id=team_id
        )
        return cast(Dict[str, Any], result) if isinstance(result, dict) else None

    async def skill_update(
        self,
        skill_id: str,
        payload: Dict[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.update_skill, skill_id, _strip_none(payload), team_id=team_id
        )

    async def skill_library_update(
        self,
        skill_id: str,
        payload: Dict[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Save editor fields while preserving intentional empty strings."""
        document_fields = {
            key: value for key, value in payload.items() if value is not None
        }
        return await self._call_dict(
            self.api.update_skill, skill_id, document_fields, team_id=team_id
        )

    async def skill_delete(
        self, skill_id: str, *, team_id: Optional[str] = None
    ) -> None:
        await self._call(self.api.delete_skill, skill_id, team_id=team_id)

    async def skill_trash(
        self, skill_id: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        return await self._call_dict(self.api.trash_skill, skill_id, team_id=team_id)

    async def skill_fork(
        self,
        skill_id: str,
        payload: Dict[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.fork_skill, skill_id, _strip_none(payload), team_id=team_id
        )

    async def skill_fork_personal(
        self,
        skill_id: str,
        source_release_id: str,
        *,
        name: Optional[str] = None,
    ) -> PersonalForkResource:
        """Create a personal draft fork pinned to one API-approved release.

        The API remains the authority for authorization and release eligibility;
        this adapter only rejects unusable success payloads.
        """
        result: object = await self._call(
            self.api.fork_personal_skill,
            skill_id,
            source_release_id,
            name=name,
        )
        return _require_personal_fork_resource(result)

    async def skill_export(
        self, skill_id: str, format: str, *, team_id: Optional[str] = None
    ) -> str:
        """Forward export to the API; MCP does not render export formats locally."""
        result = await self._call(
            self.api.export_skill, skill_id, format, team_id=team_id
        )
        if not isinstance(result, str):
            raise ValueError("Invalid skill export response from API")
        return result

    async def skill_import_github(
        self,
        repo_url: str,
        *,
        scope: str = "personal",
        paths: Optional[List[str]] = None,
        team_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        return await self._call_list(
            self.api.import_github_skill,
            repo_url,
            scope=scope,
            paths=paths,
            team_id=team_id,
        )

    async def skill_import_personal(
        self,
        repo_url: str,
        *,
        paths: Optional[List[str]] = None,
        source_branch: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        return await self._call_list(
            self.api.import_personal_skill,
            repo_url,
            paths=paths,
            source_branch=source_branch,
            team_id=None,
        )

    async def skill_import_personal_file(
        self, files: List[Dict[str, Any]]
    ) -> List[Dict[str, Any]]:
        return await self._call_list(self.api.import_personal_file, files, team_id=None)

    async def skill_create_revision(
        self, skill_id: str, payload: Dict[str, Any], *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.create_skill_revision,
            skill_id,
            _strip_none(payload),
            team_id=team_id,
        )

    async def skill_release_create(
        self, skill_id: str, payload: Dict[str, Any], *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        """Create a draft release snapshot; API owns all release policy."""
        return await self._call_dict(
            self.api.create_skill_release,
            skill_id,
            _strip_none(payload),
            team_id=team_id,
        )

    async def skill_release_publish(
        self,
        skill_id: str,
        *,
        release_id: str,
        version: str,
        changelog: str,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.publish_skill_release,
            skill_id,
            release_id=release_id,
            version=version,
            changelog=changelog,
            team_id=team_id,
        )

    async def skill_release_deprecate(
        self,
        skill_id: str,
        release_id: str,
        reason: str,
        *,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.deprecate_skill_release,
            skill_id,
            release_id,
            reason,
            team_id=team_id,
        )

    async def skill_release_revoke(
        self,
        skill_id: str,
        release_id: str,
        reason: str,
        *,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.revoke_skill_release, skill_id, release_id, reason, team_id=team_id
        )

    async def skill_release_list(
        self,
        skill_id: str,
        *,
        status: Optional[str] = None,
        limit: int = 20,
        offset: int = 0,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Forward the API page unchanged; ordering and authorization are API-owned."""
        return await self._call_dict(
            self.api.list_skill_releases,
            skill_id,
            status=status,
            limit=limit,
            offset=offset,
            team_id=team_id,
        )

    async def skill_release_get(
        self,
        skill_id: str,
        release_id: str,
        *,
        include_content: bool = False,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.get_skill_release,
            skill_id,
            release_id,
            include_content=include_content,
            team_id=team_id,
        )

    async def skill_artifact_compatibility(
        self,
        skill_id: str,
        release_id: str,
        *,
        canonical_hash: str,
        runtime: str,
        contract_version: str,
        allow_experimental: bool,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.get_skill_artifact_compatibility,
            skill_id,
            release_id,
            canonical_hash=canonical_hash,
            runtime=runtime,
            contract_version=contract_version,
            allow_experimental=allow_experimental,
            team_id=team_id,
        )

    async def skill_compatibility(
        self,
        skill_id: str,
        release_id: str,
        *,
        canonical_hash: str,
        runtime: str,
        contract_version: str,
        allow_experimental: bool,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Forward the API-owned compatibility decision without local policy."""
        return await self._call_dict(
            self.api.get_skill_compatibility,
            skill_id,
            release_id,
            canonical_hash=canonical_hash,
            runtime=runtime,
            contract_version=contract_version,
            allow_experimental=allow_experimental,
            team_id=team_id,
        )

    async def skill_distribution_request(
        self, skill_id: str, payload: Dict[str, Any], *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.request_skill_distribution_initial,
            skill_id,
            _strip_none(payload),
            team_id=team_id,
        )

    async def skill_distribution_export(
        self,
        skill_id: str,
        *,
        release_id: str,
        runtime: str,
        runtime_version: str,
        allow_experimental: bool,
        target: str,
        idempotency_key: str,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Transport the explicit export contract without creating local policy."""
        return await self._call_dict(
            self.api.request_claude_skill_export,
            skill_id,
            release_id=release_id,
            runtime=runtime,
            runtime_version=runtime_version,
            allow_experimental=allow_experimental,
            target=target,
            idempotency_key=idempotency_key,
            team_id=team_id,
        )

    async def skill_distribution_remove(
        self, skill_id: str, payload: Dict[str, Any], *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        # API owns the safe blocked boundary; MCP never touches local files.
        return await self._call_dict(
            self.api.remove_skill_distribution,
            skill_id,
            _strip_none(payload),
            team_id=team_id,
        )

    async def skill_distribution_results(
        self,
        skill_id: str,
        distribution_ids: List[str],
        *,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Transport the API-owned aggregate and evidence unchanged."""
        return await self._call_dict(
            self.api.get_skill_distribution_results,
            skill_id,
            distribution_ids,
            team_id=team_id,
        )

    async def skill_distribution_update(
        self,
        skill_id: str,
        *,
        release_id: str,
        runtime: str,
        runtime_version: str,
        allow_experimental: bool,
        target: str,
        base_release_id: str,
        observed_hash: str,
        idempotency_key: str,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Forward one explicit distribution request; API owns all policy."""
        return await self._call_dict(
            self.api.request_skill_distribution,
            skill_id,
            release_id=release_id,
            runtime=runtime,
            runtime_version=runtime_version,
            allow_experimental=allow_experimental,
            target=target,
            base_release_id=base_release_id,
            observed_hash=observed_hash,
            idempotency_key=idempotency_key,
            team_id=team_id,
        )

    async def skill_distribution_rollback(
        self,
        skill_id: str,
        *,
        target_release_id: str,
        runtime: str,
        runtime_version: str,
        allow_experimental: bool,
        target: str,
        observed_hash: str,
        idempotency_key: str,
        reason: Optional[str] = None,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Forward one explicit rollback request; API selects and authorizes the predecessor."""
        return await self._call_dict(
            self.api.request_skill_distribution_rollback,
            skill_id,
            {
                "targetReleaseId": target_release_id,
                "runtime": runtime,
                "runtimeVersion": runtime_version,
                "allowExperimental": allow_experimental,
                "target": target,
                "observedHash": observed_hash,
                "idempotencyKey": idempotency_key,
                "reason": reason,
            },
            team_id=team_id,
        )

    async def skill_distribution_complete(
        self,
        skill_id: str,
        distribution_id: str,
        *,
        observed_hash: str,
        runtime_version: str,
        verified_at: str,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.complete_skill_distribution,
            skill_id,
            distribution_id,
            observed_hash=observed_hash,
            runtime_version=runtime_version,
            verified_at=verified_at,
            team_id=team_id,
        )

    async def skill_distribution_fail(
        self,
        skill_id: str,
        distribution_id: str,
        *,
        code: str,
        message: str,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.fail_skill_distribution,
            skill_id,
            distribution_id,
            code=code,
            diagnostic=message,
            team_id=team_id,
        )

    async def skill_list_revisions(
        self, skill_id: str, *, team_id: Optional[str] = None
    ) -> List[Dict[str, Any]]:
        return await self._call_list(
            self.api.list_skill_revisions, skill_id, team_id=team_id
        )

    async def skill_restore_revision(
        self,
        skill_id: str,
        revision_id: str,
        *,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.restore_skill_revision,
            skill_id,
            revision_id,
            team_id=team_id,
        )

    async def skill_submit_revision(
        self, skill_id: str, revision_id: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.submit_skill_revision, skill_id, revision_id, team_id=team_id
        )

    async def skill_submit_for_review(
        self,
        skill_id: str,
        *,
        revision_id: str,
        scope: Literal["team", "organization"],
        tenant_id: str,
        skill_team_id: Optional[str] = None,
        comment: Optional[str] = None,
        team_id: Optional[str] = None,
    ) -> SkillSubmission:
        return cast(
            SkillSubmission,
            await self._call_dict(
                self.api.submit_skill_for_review,
                skill_id,
                revision_id=revision_id,
                scope=scope,
                tenant_id=tenant_id,
                skill_team_id=skill_team_id,
                comment=comment,
                team_id=team_id,
            ),
        )

    async def skill_get_submission(
        self, skill_id: str, submission_id: str, *, team_id: Optional[str] = None
    ) -> SkillSubmission:
        return cast(
            SkillSubmission,
            await self._call_dict(
                self.api.get_skill_submission, skill_id, submission_id, team_id=team_id
            ),
        )

    async def skill_decide_submission(
        self,
        submission_id: str,
        *,
        decision: Literal["approved", "rejected"],
        comment: str,
        version: Optional[str] = None,
        team_id: Optional[str] = None,
    ) -> ReviewDecision:
        """Transport one approval/rejection to the API decision endpoint.

        The API is the sole authorization authority; this adapter applies no
        local policy and propagates 403/409/422 responses unchanged.
        """
        return cast(
            ReviewDecision,
            await self._call_dict(
                self.api.decide_skill_submission,
                submission_id,
                decision=decision,
                comment=comment,
                version=version,
                team_id=team_id,
            ),
        )

    async def skill_get_submission_decision(
        self, skill_id: str, submission_id: str, *, team_id: Optional[str] = None
    ) -> ReviewDecision:
        return cast(
            ReviewDecision,
            await self._call_dict(
                self.api.get_skill_submission_decision,
                skill_id,
                submission_id,
                team_id=team_id,
            ),
        )

    async def skill_review_revision(
        self,
        skill_id: str,
        revision_id: str,
        payload: Dict[str, Any],
        *,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.review_skill_revision,
            skill_id,
            revision_id,
            _strip_none(payload),
            team_id=team_id,
        )

    async def skill_reopen_revision(
        self, skill_id: str, revision_id: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.reopen_skill_revision, skill_id, revision_id, team_id=team_id
        )


__all__ = [
    "InternalSkillCategory",
    "InternalSkillFilters",
    "InternalSkillScope",
    "SkillPage",
    "SkillGrant",
    "PersonalForkResource",
    "ReviewDecision",
    "SkillDecisionRelease",
    "SkillResource",
    "SkillSubmission",
    "SourceRelease",
    "SkillService",
]
