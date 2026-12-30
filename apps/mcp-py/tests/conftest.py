"""Global test fixtures for allye-mcp-py.

Provides shared ``AppContext``, ``FakeApi`` variants, and a
``MagicMock``-based ``mock_api_client`` so individual test files don't
need to repeat boilerplate setup.

Usage in a test file::

    async def test_something(app_context, fake_productivity_api):
        # app_context already wired with fake_productivity_api
        tool = ProductivityTool(app_context)
        ...
"""

from __future__ import annotations

import logging
import socket
import sys
from pathlib import Path
from typing import Any, Dict, List
from unittest.mock import MagicMock

import pytest

from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.config import Settings
from allye_mcp.infrastructure.context import AppContext

# ---------------------------------------------------------------------------
# Ensure repo root is on sys.path (kept from original conftest.py)
# ---------------------------------------------------------------------------


def _ensure_repo_on_path() -> None:
    root = Path(__file__).resolve().parent.parent
    str_root = str(root)
    if str_root not in sys.path:
        sys.path.insert(0, str_root)


_ensure_repo_on_path()


# ---------------------------------------------------------------------------
# Common test data
# ---------------------------------------------------------------------------

SAMPLE_TEAMS = [
    {"id": "aaa-111", "name": "Development", "prefix": "DVPT"},
    {"id": "bbb-222", "name": "Marketing", "prefix": "MKTG"},
]

DEFAULT_TEAM_ID = "team-test-1"


# ---------------------------------------------------------------------------
# Settings fixture (session-scoped — Settings is immutable)
# ---------------------------------------------------------------------------


@pytest.fixture(scope="session")
def settings() -> Settings:
    """Test-safe Settings instance using defaults."""
    return Settings()


# ---------------------------------------------------------------------------
# Logger fixture
# ---------------------------------------------------------------------------


@pytest.fixture()
def test_logger() -> logging.Logger:
    """Dedicated logger for tests, prevents noise on stdout."""
    logger = logging.getLogger("test")
    logger.setLevel(logging.WARNING)  # suppress info/debug in tests
    return logger


# ---------------------------------------------------------------------------
# MagicMock-based API client
# ---------------------------------------------------------------------------


@pytest.fixture()
def mock_api_client() -> MagicMock:
    """A ``MagicMock`` standing in for ``AllyeApiClient``.

    Use this when you need to assert method calls or set up return values::

        mock_api_client.get_profile.return_value = {...}
    """
    mock = MagicMock()
    mock.update_token = MagicMock()
    # ALY-16: no default team unless a test sets one (a bare MagicMock
    # would otherwise be returned and must never pass for a team).
    mock.get_default_team.return_value = None
    return mock


# ---------------------------------------------------------------------------
# FakeApi implementations — in-memory backends for each tool domain
# ---------------------------------------------------------------------------


class FakeProductivityApi:
    """In-memory fake for ProductivityTool API calls."""

    def __init__(self) -> None:
        self.items: Dict[str, Dict[str, Any]] = {}
        self.counter = 0
        self.user_id = "user-1"
        self.calls: List[str] = []

    def get_default_team(self) -> Dict[str, Any] | None:
        return None

    def update_token(self, token: Any) -> None:  # pragma: no cover
        pass

    def create_todo_item(
        self, payload: Dict[str, Any], *, team_id: str | None = None
    ) -> Dict[str, Any]:
        self.calls.append("create_todo_item")
        self.counter += 1
        todo_id = f"00000000-0000-4000-8000-{self.counter:012d}"
        doc = {**payload, "id": todo_id}
        self.items[todo_id] = doc
        return doc

    def list_todo_items(
        self, *, team_id: str | None = None, **params: Any
    ) -> List[Dict[str, Any]]:
        self.calls.append("list_todo_items")
        return list(self.items.values())

    def get_todo_item(
        self, todo_id: str, *, team_id: str | None = None
    ) -> Dict[str, Any]:
        self.calls.append("get_todo_item")
        return self.items[todo_id]

    def update_todo_item(
        self, todo_id: str, payload: Dict[str, Any], *, team_id: str | None = None
    ) -> Dict[str, Any]:
        self.calls.append("update_todo_item")
        self.items[todo_id].update(payload)
        return self.items[todo_id]

    def delete_todo_item(self, todo_id: str, *, team_id: str | None = None) -> None:
        self.calls.append("delete_todo_item")
        self.items.pop(todo_id, None)

    def get_todo_stats(self, *, team_id: str | None = None) -> Dict[str, Any]:
        self.calls.append("get_todo_stats")
        return {"total": len(self.items)}

    def search_todo_items(
        self, query: str, *, team_id: str | None = None, **params: Any
    ) -> List[Dict[str, Any]]:
        self.calls.append("search_todo_items")
        return [
            item
            for item in self.items.values()
            if query.lower() in item["title"].lower()
        ]

    def get_todo_overdue(self, *, team_id: str | None = None) -> List[Dict[str, Any]]:
        self.calls.append("get_todo_overdue")
        return []

    # ---- Todos v2 (ALY-146): per-user store, views, move and checklist ----
    # ``items`` is the store of ONE user. ``as_user`` returns a sibling fake with
    # its own store, so a todo or checklist item of another user is simply not
    # there and answers the same 404 as an unknown id (BR-01 parity).

    def as_user(self, user_id: str) -> "FakeProductivityApi":
        other = FakeProductivityApi()
        other.user_id = user_id
        other.counter = self.counter + 1000
        return other

    @staticmethod
    def _not_found(
        path: str, code: str = "TODO_NOT_FOUND", message: str = "Todo not found"
    ) -> AllyeApiError:
        return AllyeApiError(
            f"HTTP 404 calling /api/todo-items{path}: {message}",
            status_code=404,
            code=code,
            api_message=message,
        )

    def _owned(self, todo_id: str, path: str) -> Dict[str, Any]:
        todo = self.items.get(todo_id)
        if todo is None:
            raise self._not_found(path)
        return todo

    @staticmethod
    def _refresh_counts(todo: Dict[str, Any]) -> None:
        entries = todo.setdefault("checklist", [])
        todo["checklist_total"] = len(entries)
        todo["checklist_done"] = sum(1 for e in entries if e["done"])

    @staticmethod
    def _bucket_of(todo: Dict[str, Any], today: str) -> str:
        if todo.get("status") in ("completed", "cancelled"):
            return "logbook"
        day = todo.get("scheduledFor")
        if not day:
            return "someday"
        return "today" if day <= today else "upcoming"

    def get_todo_buckets(
        self, *, today: str, utc_offset: int | None = None
    ) -> Dict[str, Any]:
        self.calls.append("get_todo_buckets")
        counts = {"today": 0, "upcoming": 0, "someday": 0, "logbook": 0}
        overdue = now = 0
        for todo in self.items.values():
            bucket = self._bucket_of(todo, today)
            counts[bucket] += 1
            if bucket == "today":
                if todo["scheduledFor"] < today:
                    overdue += 1
                else:
                    now += 1
        return {
            "today": {
                "total": counts["today"],
                "now": now,
                "overdue": overdue,
                "later": 0,
                "closed_today": 0,
            },
            "upcoming": counts["upcoming"],
            "someday": counts["someday"],
            "logbook": counts["logbook"],
        }

    def list_todo_view(
        self,
        bucket: str,
        *,
        today: str,
        limit: int | None = None,
        cursor: str | None = None,
        **filters: Any,
    ) -> Dict[str, Any]:
        self.calls.append("list_todo_view")
        rows = [t for t in self.items.values() if self._bucket_of(t, today) == bucket]
        if filters.get("spec"):
            rows = [t for t in rows if t.get("specKey") == filters["spec"]]
        start = 0
        if cursor:
            if not cursor.startswith("c") or not cursor[1:].isdigit():
                raise AllyeApiError(
                    "HTTP 400 calling /api/todo-items/views: Invalid cursor",
                    status_code=400,
                    code="INVALID_CURSOR",
                    api_message="Invalid cursor",
                )
            start = int(cursor[1:])
        size = limit or 20
        page = rows[start : start + size]
        more = start + size < len(rows)
        return {"items": page, "next_cursor": f"c{start + size}" if more else None}

    def move_todo_item(
        self,
        todo_id: str,
        *,
        before_id: str | None = None,
        after_id: str | None = None,
    ) -> Dict[str, Any]:
        self.calls.append("move_todo_item")
        path = f"/{todo_id}/move"
        todo = self._owned(todo_id, path)
        for neighbour in (before_id, after_id):
            if neighbour is not None:
                self._owned(neighbour, path)
        if todo.get("status") in ("completed", "cancelled"):
            raise AllyeApiError(
                f"HTTP 409 calling /api/todo-items{path}: Reopen the todo before moving it.",
                status_code=409,
                code="TODO_CLOSED",
                api_message="Reopen the todo before moving it.",
            )
        order = list(self.items)
        order.remove(todo_id)
        anchor = after_id if after_id is not None else before_id
        index = order.index(anchor) + (1 if after_id is not None else 0)
        order.insert(index, todo_id)
        self.items = {key: self.items[key] for key in order}
        for place, key in enumerate(order, start=1):
            self.items[key]["position"] = place * 65536
        return {"todo": todo, "renumbered": False}

    def add_todo_checklist_item(self, todo_id: str, *, text: str) -> Dict[str, Any]:
        self.calls.append("add_todo_checklist_item")
        todo = self._owned(todo_id, f"/{todo_id}/checklist")
        entries = todo.setdefault("checklist", [])
        self.counter += 1
        item = {
            "id": f"a1b2c3d4-0000-4000-8000-{self.counter:012d}",
            "text": text,
            "done": False,
            "done_at": None,
            "position": (len(entries) + 1) * 65536,
        }
        entries.append(item)
        self._refresh_counts(todo)
        return item

    def _item(self, todo_id: str, item_id: str) -> Dict[str, Any]:
        path = f"/{todo_id}/checklist/{item_id}"
        todo = self._owned(todo_id, path)
        for entry in todo.get("checklist", []):
            if entry["id"] == item_id:
                return entry
        raise self._not_found(
            path, "CHECKLIST_ITEM_NOT_FOUND", "Checklist item not found"
        )

    def update_todo_checklist_item(
        self,
        todo_id: str,
        item_id: str,
        *,
        text: str | None = None,
        done: bool | None = None,
    ) -> Dict[str, Any]:
        self.calls.append("update_todo_checklist_item")
        item = self._item(todo_id, item_id)
        if text is not None:
            item["text"] = text
        if done is not None:
            item["done"] = done
            item["done_at"] = "2026-10-18T10:00:00.000Z" if done else None
        self._refresh_counts(self.items[todo_id])
        return item

    def remove_todo_checklist_item(self, todo_id: str, item_id: str) -> None:
        self.calls.append("remove_todo_checklist_item")
        item = self._item(todo_id, item_id)
        todo = self.items[todo_id]
        todo["checklist"].remove(item)
        self._refresh_counts(todo)


class FakeIntelligenceApi:
    """In-memory fake for IntelligenceTool API calls."""

    def __init__(self) -> None:
        self.memories: List[Dict[str, Any]] = []
        self.already_prompted: bool = False
        self.dismissed: bool = False
        self.applied_relocations: List[Dict[str, Any]] = []

    def get_default_team(self) -> Dict[str, Any] | None:
        return None

    def update_token(self, token: Any) -> None:  # pragma: no cover
        pass

    def get_profile(self) -> Dict[str, Any]:
        # ALY-16: a single-team user, so memory writes resolve that team.
        return {"teams": [{"id": DEFAULT_TEAM_ID, "name": "Solo", "prefix": "SOLO"}]}

    def save_memory(
        self, payload: Dict[str, Any], *, team_id: str | None = None
    ) -> Dict[str, Any]:
        # Mirrors SaveMemoryResponseDto (created branch): no version field.
        memory = {
            **payload,
            "memoryId": f"mem-{len(self.memories) + 1}",
            "action": "created",
        }
        self.memories.append(memory)
        return memory

    def search_memories(self, payload: Dict[str, Any]) -> List[Dict[str, Any]]:
        limit = payload.get("limit", 5)
        return [
            {
                "id": mem.get("memoryId"),
                "title": mem.get("title"),
                "content": (
                    mem.get("content") if payload.get("return_content") else None
                ),
                "tags": mem.get("tags", []),
                "similarity": 0.85,
            }
            for mem in self.memories[:limit]
        ]

    def get_memory_graph(
        self,
        memory_id: str,
        *,
        depth: int = 1,
        relation_types=None,
        include_invalidated: bool = False,
        graph_limit: int | None = None,
        team_id: str | None = None,
    ) -> Dict[str, Any]:
        return {
            "rootMemoryId": memory_id,
            "nodes": [
                {"id": memory_id, "title": "Root Memory", "tags": [], "depth": 0}
            ],
            "edges": [],
            "stats": {"totalNodes": 1, "totalEdges": 0, "maxDepthReached": 0},
        }

    def get_memory_relations(
        self,
        memory_id: str,
        *,
        direction: str = "both",
        relation_types=None,
        include_invalidated: bool = False,
        team_id: str | None = None,
    ) -> Dict[str, Any]:
        return {"memoryId": memory_id, "outgoing": [], "incoming": []}

    def list_relocation_candidates(
        self,
        *,
        limit: int = 20,
        offset: int = 0,
        team_id: str | None = None,
    ) -> Dict[str, Any]:
        candidates = [
            {
                "id": mem.get("memoryId"),
                "title": mem.get("title"),
                "contentPreview": (mem.get("content") or "")[:280],
                "tags": mem.get("tags", []),
                "suggestedSector": "decisions",
                "suggestedScope": "team",
                "confidence": 0.8,
                "source": "llm",
            }
            for mem in self.memories[offset : offset + limit]
        ]
        return {
            "candidates": candidates,
            "total": len(self.memories),
            "alreadyPrompted": self.already_prompted,
        }

    def apply_relocations(
        self,
        relocations: List[Dict[str, Any]],
        *,
        team_id: str | None = None,
    ) -> Dict[str, Any]:
        self.applied_relocations.extend(relocations)
        self.already_prompted = True
        return {
            "results": [
                {
                    "memoryId": r.get("memoryId"),
                    "action": "relocated",
                    "reason": 'Moved to team scope under sector "%s"' % r.get("sector"),
                }
                for r in relocations
            ]
        }

    def dismiss_relocation(self, *, team_id: str | None = None) -> Dict[str, Any]:
        self.dismissed = True
        self.already_prompted = True
        return {"dismissed": True}

    def _as_read(self, mem: Dict[str, Any]) -> Dict[str, Any]:
        # ALY-39.1: the real read shape — a bare Prisma row with snake_case
        # keys (allye-api memories.repository list select / findOne).
        return {
            "id": mem.get("memoryId"),
            "user_id": "user-1",
            "title": mem.get("title"),
            "tags": mem.get("tags", []),
            "priority_score": 0.5,
            "sector": mem.get("sector", "knowledge"),
            "scope": mem.get("scope", "team"),
            "pinned": False,
            "team_id": None,
            "access_count": 0,
            "last_accessed": None,
            "created_at": "2026-09-01T12:00:00.000Z",
            "updated_at": mem.get("updatedAt", "2026-10-01T12:00:00.000Z"),
            "content": mem.get("content"),
            **({"owned": mem["owned"]} if "owned" in mem else {}),
        }

    def get_memory(
        self, memory_id: str, *, team_id: str | None = None
    ) -> Dict[str, Any]:
        for mem in self.memories:
            if mem.get("memoryId") == memory_id:
                return self._as_read(mem)
        raise AllyeApiError(
            f"HTTP 404 calling /api/memories/{memory_id}: Memory not found",
            status_code=404,
            api_message="Memory not found",
        )

    def list_memories(
        self, *, team_id: str | None = None, **filters: Any
    ) -> List[Dict[str, Any]]:
        # GET /api/memories answers a bare array (after `data` is unwrapped).
        offset = filters.get("offset", 0)
        limit = filters.get("limit", 500)
        return [self._as_read(mem) for mem in self.memories[offset : offset + limit]]

    def get_preferences(self, *, team_id: str | None = None) -> Dict[str, Any]:
        # TEMA-2108: mirrors GET /memories/preferences — pinned,
        # preferences-sector memories only.
        items = [
            {
                "id": mem.get("memoryId"),
                "title": mem.get("title"),
                "content": mem.get("content"),
                "tags": mem.get("tags", []),
                "createdAt": mem.get("createdAt"),
                "updatedAt": mem.get("updatedAt"),
            }
            for mem in self.memories
            if mem.get("sector") == "preferences"
        ]
        return {"items": items}


class FakeInitializeApi:
    """In-memory fake for InitializeTool API calls."""

    def get_default_team(self) -> Dict[str, Any] | None:
        return None

    def list_memories(self, **_params: Any) -> Dict[str, Any]:
        return {"memories": [{"title": "Última sessão", "id": "mem-1"}]}

    def get_profile(self) -> Dict[str, Any]:
        return {
            "user": {"id": "user-1", "name": "Usuário", "language": "pt-BR"},
            "tenant": {"name": "Allye"},
        }

    def list_tasks(self, **_params: Any) -> Dict[str, Any]:
        return {
            "data": [
                {
                    "id": "task-1",
                    "key": "ALY-7.1",
                    "title": "Sample task",
                    "status": "in_progress",
                    "spec": {"key": "ALY-7"},
                }
            ]
        }

    def list_specs(self, **_params: Any) -> Dict[str, Any]:
        return {"data": [{"id": "spec-1", "key": "ALY-8", "title": "Sample spec"}]}


# ---------------------------------------------------------------------------
# FakeApi fixtures
# ---------------------------------------------------------------------------


@pytest.fixture()
def fake_projects_api():
    """In-memory Projects API with the design §7 state machines (flow test)."""
    from tests.fake_projects_api import FakeProjectsApi

    return FakeProjectsApi()


@pytest.fixture()
def fake_productivity_api() -> FakeProductivityApi:
    return FakeProductivityApi()


@pytest.fixture()
def fake_intelligence_api() -> FakeIntelligenceApi:
    return FakeIntelligenceApi()


@pytest.fixture()
def fake_initialize_api() -> FakeInitializeApi:
    return FakeInitializeApi()


def set_default_team(
    api_client: Any, team_id: str | None, name: str | None = None
) -> None:
    """Make ``api_client.get_default_team()`` return ``team_id`` (or None)."""
    team = {"id": team_id, "name": name or "Default", "prefix": "DFLT"}
    value = team if team_id else None
    if isinstance(api_client, MagicMock):
        api_client.get_default_team.return_value = value
        api_client.get_default_team.side_effect = None
    else:
        api_client.get_default_team = lambda: value


# ---------------------------------------------------------------------------
# AppContext factory fixture
# ---------------------------------------------------------------------------


@pytest.fixture()
def make_context(settings: Settings, test_logger: logging.Logger):
    """Factory fixture — call it with an api_client to get a wired AppContext.

    Usage::

        def test_foo(make_context, fake_productivity_api):
            ctx = make_context(fake_productivity_api, default_team="team-1")
            ...
    """

    def _factory(
        api_client: Any,
        *,
        default_team: str | None = None,
        default_team_name: str | None = None,
        user_teams: list[dict[str, Any]] | None = None,
    ) -> AppContext:
        # ALY-16 (D-10): there is no session team. ``default_team`` stubs the
        # user's API default team, read per call by the [BR-02] cascade
        # through ``get_default_team``.
        if default_team is not None:
            set_default_team(api_client, default_team, default_team_name)
        return AppContext(
            settings=settings,
            logger=test_logger,
            api_client=api_client,
            user_teams=user_teams,
        )

    return _factory


@pytest.fixture
def refused_url():
    """Base URL of a local port that refuses every connection.

    The port stays bound, without listening, until the test ends. A port that is released first can be
    taken by any other process on the machine, and the request then reaches a real server.
    """
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        yield f"http://127.0.0.1:{probe.getsockname()[1]}"
