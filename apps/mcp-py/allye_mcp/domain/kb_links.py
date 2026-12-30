# SPDX-License-Identifier: Elastic-2.0
"""Backlinks, history and restore handlers of the ``kb`` tool (ALY-45.6)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, Mapping, Optional

from allye_mcp.domain._service_base import ServiceBase
from allye_mcp.domain.kb_read import READ_CAP, truncate_markdown

_PAGE_REFERENCE = ("short_id", "url_path", "space_kind")
_VERSION_HINT = (
    "This version is longer than {cap} characters and was truncated after "
    "{shown} of {total} characters. kb_restore restores the whole version."
)


@dataclass(slots=True)
class KbLinksService(ServiceBase):
    api: Any

    async def backlinks(
        self, page: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.kb_backlinks, page, limit=limit, cursor=cursor
        )

    async def spec_pages(
        self, spec: str, *, limit: Optional[int] = None, cursor: Optional[str] = None
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.kb_spec_pages, spec, limit=limit, cursor=cursor
        )

    async def history(
        self,
        page: str,
        *,
        version: Optional[int] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> Dict[str, Any]:
        if version is not None:
            data = await self._call_dict(self.api.kb_get_version, page, version)
            content = data.get("content_md")
            if isinstance(content, str):
                shown = truncate_markdown(content)
                if shown is not None:
                    data.pop("content_sha256", None)
                    data.pop("section_sha256", None)
                    data["content_md"] = shown
                    data["truncated"] = True
                    data["hint"] = _VERSION_HINT.format(
                        cap=READ_CAP, shown=len(shown), total=len(content)
                    )
            return data
        data = await self._call_dict(
            self.api.kb_list_versions, page, limit=limit, cursor=cursor
        )
        # Every version carries the page's reference fields ([AC-17]).
        reference = {key: data[key] for key in _PAGE_REFERENCE if key in data}
        items = data.get("items")
        if isinstance(items, list):
            data["items"] = [
                {**reference, **item} if isinstance(item, dict) else item
                for item in items
            ]
        return data

    async def restore(
        self, page: str, version: int, payload: Mapping[str, Any]
    ) -> Dict[str, Any]:
        return await self._call_dict(
            self.api.kb_restore_version, page, version, dict(payload)
        )
