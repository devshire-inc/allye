# SPDX-License-Identifier: Elastic-2.0
"""Specs domain service.

Open items, coverage, staleness and dependency data all come from the API
(``SpecDetail``, ``SpecContext``, ``SpecCoverage``, ``stale_days``); nothing
is parsed or computed locally.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple

from allye_mcp.domain.projects import Page, ProjectsServiceBase


def default_diff_range(current_version: Optional[int]) -> Optional[Tuple[int, int]]:
    """``current-1 → current``; ``None`` when there is no previous version."""
    if not isinstance(current_version, int) or current_version < 2:
        return None
    return current_version - 1, current_version


@dataclass(slots=True)
class SpecService(ProjectsServiceBase):
    api: Any
    logger: Any = None

    async def list(self, *, team_id: Optional[str] = None, **filters: Any) -> Page:
        return await self._call_page(self.api.list_specs, team_id=team_id, **filters)

    async def stale(
        self,
        project: Optional[str],
        *,
        days: int,
        limit: int = 20,
        team_id: Optional[str] = None,
    ) -> Page:
        """``stale_days`` forces ``status=in_progress``, oldest activity first,
        and fills ``last_activity_at``; without ``project`` it spans the tenant."""
        return await self._call_page(
            self.api.list_specs,
            team_id=team_id,
            project_id=project,
            stale_days=days,
            limit=limit,
        )

    async def get(self, spec: str, *, team_id: Optional[str] = None):
        return await self._call_dict(self.api.get_spec, spec, team_id=team_id)

    async def get_version(
        self, spec: str, version: int, *, team_id: Optional[str] = None
    ):
        return await self._call_dict(
            self.api.get_spec_version, spec, version, team_id=team_id
        )

    async def context(self, spec: str, *, team_id: Optional[str] = None):
        return await self._call_dict(self.api.get_spec_context, spec, team_id=team_id)

    async def create(self, payload: Dict[str, Any], *, team_id: Optional[str] = None):
        return await self._call_dict(self.api.create_spec, payload, team_id=team_id)

    async def validate(
        self, payload: Dict[str, Any], *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        return await self._call_dict(self.api.validate_spec, payload, team_id=team_id)

    async def update(
        self, spec: str, payload: Dict[str, Any], *, team_id: Optional[str] = None
    ):
        return await self._call_dict(
            self.api.update_spec, spec, payload, team_id=team_id
        )

    async def transition(
        self,
        spec: str,
        transition: str,
        payload: Optional[Dict[str, Any]] = None,
        *,
        team_id: Optional[str] = None,
    ):
        return await self._call_dict(
            self.api.transition_spec, spec, transition, payload or {}, team_id=team_id
        )

    async def versions(
        self, spec: str, *, limit: int = 20, team_id: Optional[str] = None
    ) -> List[Dict[str, Any]]:
        """Newest ``limit`` versions (the API returns all of them, newest first)."""
        versions = await self._call_list(
            self.api.list_spec_versions, spec, team_id=team_id
        )
        return versions[:limit]

    async def diff(
        self,
        spec: str,
        from_version: int,
        to_version: int,
        *,
        team_id: Optional[str] = None,
    ):
        return await self._call_dict(
            self.api.diff_spec_versions,
            spec,
            from_version,
            to_version,
            team_id=team_id,
        )

    async def anchors(
        self,
        spec: str,
        *,
        include_deprecated: bool = False,
        team_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        return await self._call_list(
            self.api.list_spec_anchors,
            spec,
            include_deprecated=include_deprecated,
            team_id=team_id,
        )

    async def coverage(self, spec: str, *, team_id: Optional[str] = None):
        return await self._call_dict(self.api.get_spec_coverage, spec, team_id=team_id)

    async def add_dependency(
        self, spec: str, depends_on: str, *, team_id: Optional[str] = None
    ):
        return await self._call_dict(
            self.api.add_spec_dependency, spec, depends_on, team_id=team_id
        )

    async def remove_dependency(
        self, spec: str, depends_on: str, *, team_id: Optional[str] = None
    ):
        return await self._call_dict(
            self.api.remove_spec_dependency, spec, depends_on, team_id=team_id
        )


__all__ = ["SpecService", "default_diff_range"]
