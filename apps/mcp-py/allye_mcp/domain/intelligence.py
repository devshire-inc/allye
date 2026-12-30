# SPDX-License-Identifier: Elastic-2.0
"""Domain helpers for intelligence (memory) operations."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple

from allye_mcp.infrastructure.allye_api.client import AllyeApiClient
from allye_mcp.infrastructure.auth.errors import McpHttpError

# Codes whose outcome is ambiguous once the save request was sent (ALY-25 D-06).
_AMBIGUOUS_CODES = frozenset({"ALLYE_API_TIMEOUT", "ALLYE_API_UNAVAILABLE"})


def _outcome_unknown(
    first: McpHttpError, second: Optional[McpHttpError]
) -> McpHttpError:
    second_id = _rid(second) if second else "none"
    code = second.code if second and second.code in _AMBIGUOUS_CODES else first.code
    return McpHttpError(
        503,
        code,
        "Outcome unknown: the memory may or may not have been saved. "
        "The automatic re-send was already applied once "
        f"(first request id {_rid(first)}, re-send request id {second_id}). "
        "Check whether the memory exists (for example with memory_search or "
        "memory_get) before saving again; a manual retry is not guaranteed "
        "to be harmless.",
        request_id=second.request_id if second else first.request_id,
        cause=second.cause if second else first.cause,
        reached_api=None,
    )


def _rid(error: McpHttpError) -> str:
    return error.request_id or "unknown id"


@dataclass(slots=True)
class IntelligenceService:
    api: AllyeApiClient
    logger: Any

    async def save_memory_with_retry(
        self,
        *,
        title: str,
        content: str,
        tags: List[str],
        sector: Optional[str] = None,
        team_id: Optional[str] = None,
    ) -> Tuple[Dict[str, Any], Optional[str]]:
        """
        Smart save memory - an AI conflict resolver decides create/update/
        supersede/noop for content similar to an existing memory; there is
        no automatic reject by similarity threshold.

        Required:
        - title: Memory title
        - content: Memory content
        - tags: List of tags for categorization

        Optional:
        - sector: One of the 7 memory sectors (API defaults to "knowledge").
          Scope is derived from the sector server-side and is never sent here.
        """
        if not title or not title.strip():
            raise ValueError("title is required")
        if not content or not content.strip():
            raise ValueError("content is required")
        if not tags or not isinstance(tags, list) or len(tags) == 0:
            raise ValueError("tags is required and must be a non-empty list")

        payload = {
            "title": title.strip(),
            "content": content.strip(),
            "tags": [t.strip() for t in tags if t.strip()],
        }
        if sector:
            payload["sector"] = sector

        try:
            return (
                await self._call(self.api.save_memory, payload, team_id=team_id),
                None,
            )
        except McpHttpError as first:
            if first.code not in _AMBIGUOUS_CODES or first.reached_api is False:
                raise
            # Ambiguous: re-send the identical payload exactly once (NFR-02).
            # Near-duplicate resolution is server-side best effort, so the
            # re-send may return updated/superseded instead of noop.
            self.logger.warning(
                f"memory_save ambiguous ({first.code}, request id {_rid(first)}); "
                "re-sending once"
            )
            try:
                result = await self._call(
                    self.api.save_memory, payload, team_id=team_id
                )
            except McpHttpError as second:
                if second.status_code != 503:
                    raise
                raise _outcome_unknown(first, second) from second
            except Exception as second_exc:
                raise _outcome_unknown(first, None) from second_exc
            return result, _rid(first)

    async def save_memory(self, **kwargs: Any) -> Dict[str, Any]:
        """Like :meth:`save_memory_with_retry`, returning only the result."""
        result, _ = await self.save_memory_with_retry(**kwargs)
        return result

    async def search_memories(
        self,
        *,
        query: str,
        limit: int = 5,
        tags: Optional[List[str]] = None,
        include_graph: bool = False,
        graph_depth: int = 1,
        return_content: bool = False,
        sector: Optional[str] = None,
        scope: Optional[str] = None,
        team_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        if not query or not query.strip():
            raise ValueError("query is required")

        payload: Dict[str, Any] = {
            "query": query.strip(),
            "limit": limit,
        }

        if tags:
            payload["tags"] = [t.strip() for t in tags if t.strip()]

        if sector:
            payload["sector"] = sector

        if scope:
            payload["scope"] = scope

        if include_graph:
            payload["enrich_with_graph"] = True
            if graph_depth != 1:
                payload["graph_depth"] = graph_depth

        if return_content:
            payload["return_content"] = True

        return (
            await self._call(self.api.search_memories, payload, team_id=team_id) or []
        )

    async def get_memory_graph(
        self,
        *,
        memory_id: str,
        depth: int = 1,
        relation_types: Optional[List[str]] = None,
        include_invalidated: bool = False,
        graph_limit: Optional[int] = None,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        if not memory_id or not memory_id.strip():
            raise ValueError("memory_id is required")
        return await self._call(
            self.api.get_memory_graph,
            memory_id.strip(),
            depth=depth,
            relation_types=relation_types,
            include_invalidated=include_invalidated,
            graph_limit=graph_limit,
            team_id=team_id,
        )

    async def get_memory_relations(
        self,
        *,
        memory_id: str,
        direction: str = "both",
        relation_types: Optional[List[str]] = None,
        include_invalidated: bool = False,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        if not memory_id or not memory_id.strip():
            raise ValueError("memory_id is required")
        return await self._call(
            self.api.get_memory_relations,
            memory_id.strip(),
            direction=direction,
            relation_types=relation_types,
            include_invalidated=include_invalidated,
            team_id=team_id,
        )

    async def get_memory(
        self, *, memory_id: str, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        if not memory_id or not memory_id.strip():
            raise ValueError("memory_id is required")
        return await self._call(self.api.get_memory, memory_id.strip(), team_id=team_id)

    async def list_memories(
        self,
        *,
        page_size: int = 20,
        offset: int = 0,
        query: Optional[str] = None,
        tags: Optional[List[str]] = None,
        include_team: Optional[bool] = None,
        team_id: Optional[str] = None,
    ) -> Any:
        """List memories with the allowlisted filters only (ALY-39 AC-02);
        ``page_size`` is always sent as the API's ``limit`` (BR-01)."""
        filters: Dict[str, Any] = {
            "limit": page_size,
            "offset": offset,
            "query": query.strip() if query and query.strip() else None,
            "tags": tags or None,
            "include_team": include_team,
        }
        return await self._call(
            self.api.list_memories,
            team_id=team_id,
            **{k: v for k, v in filters.items() if v is not None},
        )

    async def list_relocation_candidates(
        self,
        *,
        limit: int = 20,
        offset: int = 0,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """List personal/knowledge memories eligible for the opt-in relocation
        flow (TEMA-2071/2072), each with a non-persisted sector/scope
        suggestion. Nothing is written until apply_relocations is called."""
        return await self._call(
            self.api.list_relocation_candidates,
            limit=limit,
            offset=offset,
            team_id=team_id,
        )

    async def apply_relocations(
        self,
        relocations: List[Dict[str, Any]],
        *,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Apply the user's approved relocations (TEMA-2073) — each item is
        routed through the same conflict resolver save() uses, and the
        one-time relocation marker is set once this completes."""
        if not relocations:
            raise ValueError("relocations is required and must be a non-empty list")
        return await self._call(
            self.api.apply_relocations, relocations, team_id=team_id
        )

    async def dismiss_relocation(
        self, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        """Set the one-time relocation marker without applying any
        relocation (TEMA-2076) — the "not now" path."""
        return await self._call(self.api.dismiss_relocation, team_id=team_id)

    async def get_preferences_briefing(
        self, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        """Fetch the caller's pinned, always-on preferences-sector memories
        (TEMA-2108). Small budget, no semantic search, exempt from decay —
        meant to be loaded once per session, alongside `initialize`."""
        return await self._call(self.api.get_preferences, team_id=team_id)

    async def _call(self, func, *args, team_id: Optional[str] = None, **kwargs):
        """Run ``func`` in the request context. ``team_id`` is forwarded only
        when set, so it overrides the session team for this call alone."""
        from allye_mcp.domain._service_base import run_in_context

        if team_id is not None:
            kwargs["team_id"] = team_id
        return await run_in_context(func, *args, **kwargs)
