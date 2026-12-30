# SPDX-License-Identifier: Elastic-2.0
"""Search handler of the ``kb`` tool (ALY-45.3).

Personal notes are returned only when the call asks for them explicitly
(``space_kind=personal``, ``space=~me`` or ``include_personal=true``); the API
enforces this ([D-07]) and the tool drops any personal hit of a call that did
not ask, so a server regression cannot leak them ([BR-09], [AC-01]).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, List, Optional

from allye_mcp.domain._service_base import ServiceBase

SEARCH_DEFAULT_LIMIT = 10
SEARCH_MAX_LIMIT = 20

_HIT_FIELDS = (
    "id",
    "short_id",
    "url_path",
    "space_kind",
    "space_key",
    "title",
    "breadcrumb",
    "heading_path",
    # occurrence among identical heading paths: kb_read index= (ALY-54 AC-07);
    # null until the page's chunks are re-indexed
    "heading_index",
    "stale",
    "mode",
)


def wants_personal(
    *,
    space: Optional[str] = None,
    space_kind: Optional[str] = None,
    include_personal: Optional[bool] = None,
) -> bool:
    return space_kind == "personal" or space == "~me" or include_personal is True


_SHARED_KINDS = ("company", "project")


def _is_personal_hit(item: Dict[str, Any]) -> bool:
    """Any personal marker counts: the kind, the ``~me`` key or URL."""
    url_path = item.get("url_path")
    return (
        item.get("space_kind") == "personal"
        or item.get("space_key") == "~me"
        or (isinstance(url_path, str) and url_path.startswith("/kb/~me/"))
    )


def _is_shared_hit(item: Dict[str, Any]) -> bool:
    """Fails closed: a hit without a known shared kind is not shared."""
    return item.get("space_kind") in _SHARED_KINDS and not _is_personal_hit(item)


def _hit(item: Dict[str, Any]) -> Dict[str, Any]:
    hit = {key: item.get(key) for key in _HIT_FIELDS if key in item}
    if _is_personal_hit(item):
        hit["space_kind"] = "personal"  # always labelled ([AC-20])
    if "rank" in item:
        hit["score"] = item.get("rank")
    if "snippet" in item:
        hit["snippet"] = item.get("snippet")
    return hit


@dataclass(slots=True)
class KbSearchService(ServiceBase):
    api: Any

    async def search(self, **filters: Any) -> Dict[str, Any]:
        """``filters`` are the request fields of ``kb_search``, already
        validated; ``query`` is sent as the API's ``q``."""
        filters["q"] = filters.pop("query")
        limit = int(filters.get("limit") or SEARCH_DEFAULT_LIMIT)
        limit = max(1, min(limit, SEARCH_MAX_LIMIT))
        filters["limit"] = limit
        personal = wants_personal(
            space=filters.get("space"),
            space_kind=filters.get("space_kind"),
            include_personal=filters.get("include_personal"),
        )
        if not filters.get("include_personal"):
            filters.pop("include_personal", None)
        result = await self._call_dict(self.api.kb_search, **filters)
        raw = result.get("items")
        items: List[Dict[str, Any]] = [
            item
            for item in (raw if isinstance(raw, list) else [])
            if isinstance(item, dict)
        ]
        if not personal:
            items = [item for item in items if _is_shared_hit(item)]
        return {"items": [_hit(item) for item in items[:limit]]}


__all__ = [
    "KbSearchService",
    "SEARCH_DEFAULT_LIMIT",
    "SEARCH_MAX_LIMIT",
    "wants_personal",
]
