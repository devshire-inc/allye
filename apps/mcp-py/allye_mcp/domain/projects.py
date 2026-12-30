# SPDX-License-Identifier: Elastic-2.0
"""Projects and Epics domain services.

References (keys or UUIDs) go straight to the API, which accepts both in
every ``:id`` and body/query reference (allye-api plan §6). The only local
resolution is app names → app ids for spec payloads (``app_ids``).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Dict, Iterable, List, Optional

from allye_mcp.domain._service_base import ServiceBase, _ensure_list


@dataclass(slots=True)
class Page:
    """One page of a paginated Projects list (``pagination.total``)."""

    items: List[Dict[str, Any]]
    total: int


def as_page(result: Any) -> Page:
    items = _ensure_list(result)
    total = len(items)
    if isinstance(result, dict):
        pagination = result.get("pagination")
        if isinstance(pagination, dict) and isinstance(pagination.get("total"), int):
            total = pagination["total"]
    return Page(items=items, total=total)


_UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)


def _is_uuid(value: str) -> bool:
    return bool(_UUID_RE.match(value))


_SCHEMED = re.compile(r"^([A-Za-z][A-Za-z0-9+.-]*):(//?)(.*)$", re.DOTALL)
_KNOWN_SCHEMES = frozenset({"https", "http", "ssh", "git", "git+ssh"})
# "@", its percent-encoding and its fullwidth/small forms all end the userinfo.
_AT = re.compile("@|%40|\uff20|\ufe6b")


def strip_repository_url(url: str) -> str:
    """Remove userinfo, query, fragment and ``;`` parameters ([BR-07]).

    Handles ``scheme://[userinfo@]host/path`` (also the ``scheme:/`` typo)
    and the scp form ``[user@]host:path``. The userinfo always ends at the
    LAST ``@`` (also ``%40`` and the fullwidth/small at signs), so a password
    containing ``/``, ``:``, ``?``, ``#`` or ``@`` never survives (allye-api
    rejects ``@`` in a path). Only a plain trim is applied: scheme, case,
    port and ``.git`` are kept; validation and the full [D-01] normalization
    are the API's (400 ``INVALID_REPOSITORY_URL``).
    """
    value = url.strip()
    prefix, rest = "", value
    schemed = _SCHEMED.match(value)
    if schemed and (
        schemed.group(2) == "//" or schemed.group(1).lower() in _KNOWN_SCHEMES
    ):
        prefix = f"{schemed.group(1)}:{schemed.group(2)}"
        rest = schemed.group(3)
    rest = _AT.split(rest)[-1]
    for mark in ("?", "#", ";"):
        rest = rest.split(mark, 1)[0]
    return prefix + rest


class ProjectsServiceBase(ServiceBase):
    api: Any

    async def _call_page(self, func, *args, **kwargs) -> Page:
        return as_page(await self._call(func, *args, **kwargs))


@dataclass(slots=True)
class ProjectService(ProjectsServiceBase):
    api: Any
    logger: Any = None

    async def list(
        self,
        *,
        team_id: Optional[str] = None,
        status: Optional[str] = None,
        query: Optional[str] = None,
        limit: int = 20,
        offset: int = 0,
    ) -> Page:
        return await self._call_page(
            self.api.list_projects,
            team_id=team_id,
            status=status,
            q=query,
            limit=limit,
            offset=offset,
        )

    async def get(self, project: str, *, team_id: Optional[str] = None):
        return await self._call_dict(self.api.get_project, project, team_id=team_id)

    async def create(self, payload: Dict[str, Any], *, team_id: Optional[str] = None):
        return await self._call_dict(self.api.create_project, payload, team_id=team_id)

    async def update(
        self, project: str, fields: Dict[str, Any], *, team_id: Optional[str] = None
    ):
        return await self._call_dict(
            self.api.update_project, project, fields, team_id=team_id
        )

    async def overview(self, project: str, *, team_id: Optional[str] = None):
        return await self._call_dict(
            self.api.get_project_overview, project, team_id=team_id
        )

    async def list_apps(
        self,
        project: str,
        *,
        include_archived: bool = False,
        team_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        return await self._call_list(
            self.api.list_project_apps,
            project,
            include_archived=include_archived,
            team_id=team_id,
        )

    async def create_app(
        self, project: str, payload: Dict[str, Any], *, team_id: Optional[str] = None
    ):
        return await self._call_dict(
            self.api.create_project_app, project, payload, team_id=team_id
        )

    async def update_app(
        self,
        project: str,
        app: str,
        payload: Dict[str, Any],
        *,
        team_id: Optional[str] = None,
    ):
        return await self._call_dict(
            self.api.update_project_app, project, app, payload, team_id=team_id
        )

    async def archive_app(
        self, project: str, app: str, *, team_id: Optional[str] = None
    ):
        return await self._call_dict(
            self.api.archive_project_app, project, app, team_id=team_id
        )

    async def unarchive_app(
        self, project: str, app: str, *, team_id: Optional[str] = None
    ):
        return await self._call_dict(
            self.api.unarchive_project_app, project, app, team_id=team_id
        )

    async def resolve(self, repository_url: str) -> Dict[str, Any]:
        """``POST /project-apps/resolve`` with an already stripped URL."""
        return await self._call_dict(self.api.resolve_project_app, repository_url)

    async def app_ids(
        self,
        project: str,
        refs: Iterable[str],
        *,
        team_id: Optional[str] = None,
    ) -> List[str]:
        """Resolve app names/UUIDs to UUIDs for spec payloads.

        One ``GET /projects/:id/apps?include_archived=true`` per call (only
        when a name is present), so links to archived apps are kept; the
        API decides whether an archived app may be added. No global cache:
        the HTTP transport is multi-tenant.
        """
        wanted = [ref.strip() for ref in refs if ref and ref.strip()]
        if all(_is_uuid(ref) for ref in wanted):
            return wanted
        apps = await self.list_apps(project, include_archived=True, team_id=team_id)
        by_name = {str(app.get("name", "")).lower(): app for app in apps}
        resolved: List[str] = []
        missing: List[str] = []
        for ref in wanted:
            if _is_uuid(ref):
                resolved.append(ref)
                continue
            app = by_name.get(ref.lower())
            if app and app.get("id"):
                resolved.append(str(app["id"]))
            else:
                missing.append(ref)
        if missing:
            available = ", ".join(
                f"{app.get('name')}{' [archived]' if app.get('archived_at') else ''}"
                for app in apps
            )
            raise ValueError(
                f"Unknown app(s) in {project}: {', '.join(missing)}. "
                f"Available: {available or 'none (create one with projects.app_create)'}"
            )
        return resolved


@dataclass(slots=True)
class EpicService(ProjectsServiceBase):
    api: Any
    logger: Any = None

    async def list(
        self,
        project: str,
        *,
        status: Optional[str] = None,
        limit: int = 20,
        offset: int = 0,
        team_id: Optional[str] = None,
    ) -> Page:
        return await self._call_page(
            self.api.list_epics,
            team_id=team_id,
            project_id=project,
            status=status,
            limit=limit,
            offset=offset,
        )

    async def get(self, epic: str, *, team_id: Optional[str] = None):
        return await self._call_dict(self.api.get_epic, epic, team_id=team_id)

    async def create(self, payload: Dict[str, Any], *, team_id: Optional[str] = None):
        return await self._call_dict(self.api.create_epic, payload, team_id=team_id)

    async def update(
        self, epic: str, fields: Dict[str, Any], *, team_id: Optional[str] = None
    ):
        return await self._call_dict(
            self.api.update_epic, epic, fields, team_id=team_id
        )

    async def cancel(
        self, epic: str, *, reason: Optional[str] = None, team_id: Optional[str] = None
    ):
        payload = {"reason": reason} if reason else {}
        return await self._call_dict(
            self.api.cancel_epic, epic, payload, team_id=team_id
        )

    async def reopen(
        self, epic: str, *, reason: Optional[str] = None, team_id: Optional[str] = None
    ):
        payload = {"reason": reason} if reason else {}
        return await self._call_dict(
            self.api.reopen_epic, epic, payload, team_id=team_id
        )


__all__ = [
    "EpicService",
    "Page",
    "ProjectService",
    "ProjectsServiceBase",
    "as_page",
    "strip_repository_url",
]
