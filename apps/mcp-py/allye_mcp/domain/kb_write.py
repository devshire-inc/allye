# SPDX-License-Identifier: Elastic-2.0
"""Write handlers of the ``kb`` tool: create, update, move, section (ALY-45.4/5).

Writes are never retried here: an append could double-apply. The tool turns
an ambiguous failure into a "re-read before retrying" message.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, Mapping

from allye_mcp.domain._service_base import ServiceBase
from allye_mcp.infrastructure.auth.errors import McpHttpError


@dataclass(slots=True)
class KbWriteService(ServiceBase):
    api: Any

    async def create(self, payload: Mapping[str, Any]) -> Dict[str, Any]:
        """Create a page. The API needs its space; a create given only a
        parent page takes the parent's space from a read of that page."""
        body = dict(payload)
        if not body.get("space"):
            try:
                parent = await self._call_dict(self.api.kb_get_page, body["parent"])
            except McpHttpError as exc:
                if exc.code not in ("ALLYE_API_TIMEOUT", "ALLYE_API_UNAVAILABLE"):
                    raise
                # Only the read of the parent failed: nothing was created.
                raise ValueError(
                    "kb_create could not read the parent page to find its "
                    "space, so nothing was created. Retry, or pass space "
                    "explicitly."
                ) from None
            space_id = parent.get("space_id")
            if not isinstance(space_id, str) or not space_id:
                raise ValueError(
                    "kb_create could not find the parent page's space; pass "
                    "space explicitly (space UUID, `_company`, project key or "
                    "`~me`)"
                )
            body["space"] = space_id
        return await self._call_dict(self.api.kb_create_page, body)

    async def update(self, page: str, payload: Mapping[str, Any]) -> Dict[str, Any]:
        return await self._call_dict(self.api.kb_save_page, page, dict(payload))

    async def section(self, page: str, payload: Mapping[str, Any]) -> Dict[str, Any]:
        return await self._call_dict(self.api.kb_save_section, page, dict(payload))

    async def move(self, page: str, payload: Mapping[str, Any]) -> Dict[str, Any]:
        return await self._call_dict(self.api.kb_move_page, page, dict(payload))
