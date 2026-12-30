"""Local STDIO/PAT regression coverage for MCP tools via ``ToolRegistry``.

These tests call the registry directly with the explicit PAT used by STDIO.
They do not start the HTTP resource server and are not proof of OAuth v2,
protected-resource discovery, access-token validation, or grant activity.

Environment:

- `ALLYE_API_PAT`: a personal access token of a test organization (required).
- `ALLYE_TEAM_ID`: the team to use when the existing data names none (optional).

The organization needs at least one todo and one memory of the token's user. Run with:

    PYTHONPATH=. pytest tests/integration/test_mcp_actions.py
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Any, Callable, Dict, Iterable, Mapping, Optional

import pytest

from allye_mcp.application.tool_base import ToolResponse
from allye_mcp.application.tool_registry import build_default_registry
from allye_mcp.infrastructure.config import load_settings
from allye_mcp.infrastructure.context import AppContext
from allye_mcp.infrastructure.allye_api.client import AllyeApiClient
from allye_mcp.infrastructure.logging import configure_logging


@pytest.fixture(scope="session")
def mcp_context() -> AppContext:
    pat = os.getenv("ALLYE_API_PAT")
    if not pat:
        pytest.skip("ALLYE_API_PAT is required to run MCP integration tests.")

    settings = load_settings()
    configure_logging(settings.log_level)
    logger = logging.getLogger("tests.mcp")

    client = AllyeApiClient(base_url=settings.api_url, personal_access_token=pat)

    return AppContext(settings=settings, logger=logger, api_client=client)


@pytest.fixture(scope="session")
def tool_registry(mcp_context: AppContext):
    return build_default_registry(mcp_context)


@dataclass(slots=True)
class ExistingData:
    todo_id: str
    memory_id: str
    memory_content: Optional[str]
    team_id: Optional[str]


@pytest.fixture(scope="session")
def existing_data(mcp_context: AppContext) -> ExistingData:
    client = mcp_context.api_client

    todo = _first_mapping(client.list_todo_items(limit=1))
    if not todo:
        pytest.skip("The test organization has no todo.")

    todo_id = str(todo.get("id"))

    memory = _first_mapping(
        client.list_memories(include_content=True, include_metadata=False, limit=1)
    )
    if not memory:
        pytest.skip("The test organization has no memory.")
    memory_id = str(memory.get("id"))
    memory_content = memory.get("content")

    team_id = os.getenv("ALLYE_TEAM_ID")

    return ExistingData(
        todo_id=todo_id,
        memory_id=memory_id,
        memory_content=memory_content,
        team_id=team_id,
    )


@dataclass(slots=True)
class ToolCase:
    name: str
    build_payload: Callable[[ExistingData], Optional[Dict[str, Any]]]
    validator: Callable[[ToolResponse], None]


def _text_contains(*substrings: str) -> Callable[[ToolResponse], None]:
    def _validator(response: ToolResponse) -> None:
        text = _extract_text(response)
        assert text is not None, "Tool response missing text payload"
        assert "❌" not in text, text
        for substring in substrings:
            assert substring in text, f"Expected '{substring}' in tool response"

    return _validator


def _text_ok() -> Callable[[ToolResponse], None]:
    def _validator(response: ToolResponse) -> None:
        text = _extract_text(response)
        assert text is not None, "Tool response missing text payload"
        assert "❌" not in text, text

    return _validator


TOOL_CASES: Iterable[ToolCase] = [
    ToolCase(
        name="allye_health_check",
        build_payload=lambda data: {},
        validator=_text_contains("Allye API Health"),
    ),
    ToolCase(
        name="productivity",
        build_payload=lambda data: {"action": "todo_list", "limit": 5},
        validator=_text_contains("TODOs"),
    ),
    ToolCase(
        name="productivity",
        build_payload=lambda data: {"action": "todo_get", "id": data.todo_id},
        validator=_text_contains("TODO encontrado"),
    ),
    ToolCase(
        name="productivity",
        build_payload=lambda data: {"action": "todo_stats"},
        validator=_text_contains("Estatísticas de TODOs"),
    ),
    ToolCase(
        name="productivity",
        build_payload=lambda data: {"action": "todo_overdue"},
        validator=_text_ok(),
    ),
    ToolCase(
        name="productivity",
        build_payload=lambda data: {"action": "todo_upcoming", "days": 7},
        validator=_text_ok(),
    ),
    ToolCase(
        name="productivity",
        build_payload=lambda data: {"action": "todo_categories"},
        validator=_text_ok(),
    ),
    ToolCase(
        name="productivity",
        build_payload=lambda data: {"action": "todo_tags"},
        validator=_text_ok(),
    ),
    ToolCase(
        name="intelligence",
        build_payload=lambda data: {"action": "memory_query", "limit": 5},
        validator=_text_contains("Memórias"),
    ),
    ToolCase(
        name="intelligence",
        build_payload=lambda data: {
            "action": "memory_similarity",
            "content": data.memory_content or "memória seed",
            "threshold": 0.1,
            "max_results": 3,
        },
        validator=_text_ok(),
    ),
    ToolCase(
        name="intelligence",
        build_payload=lambda data: {"action": "memory_priority", "limit": 3},
        validator=_text_ok(),
    ),
    ToolCase(
        name="knowledge",
        build_payload=lambda data: {"action": "mode_list", "limit": 20},
        validator=_text_contains("Modes"),
    ),
    ToolCase(
        name="user_config",
        build_payload=lambda data: {"action": "list", "limit": 5},
        validator=_text_contains("deprecated"),
    ),
]


@pytest.mark.parametrize(
    "tool_case",
    TOOL_CASES,
    ids=lambda case: f"{case.name}:{case.build_payload.__name__ if hasattr(case.build_payload, '__name__') else 'payload'}",
)
def test_mcp_actions(
    tool_case: ToolCase,
    tool_registry,
    mcp_context: AppContext,
    existing_data: ExistingData,
):
    payload = tool_case.build_payload(existing_data)
    if payload is None:
        pytest.skip("Required data not available for this case.")

    response = _run_tool(tool_registry, mcp_context, tool_case.name, payload)
    tool_case.validator(response)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _extract_text(response: ToolResponse) -> Optional[str]:
    content = response.get("content") if isinstance(response, Mapping) else None
    if not isinstance(content, list) or not content:
        return None
    first = content[0]
    if not isinstance(first, Mapping):
        return None
    return first.get("text")


def _first_mapping(value: Any) -> Optional[Mapping[str, Any]]:
    if isinstance(value, list) and value:
        first = value[0]
        return first if isinstance(first, Mapping) else None
    if isinstance(value, Mapping):
        # Common keys returned by the API
        for key in ("data", "items", "todo_items", "todos", "documents", "results"):
            nested = value.get(key)
            if isinstance(nested, list) and nested:
                first = nested[0]
                if isinstance(first, Mapping):
                    return first
        nested_data = value.get("data")
        if isinstance(nested_data, Mapping):
            return _first_mapping(nested_data)
    return None


def _run_tool(
    tool_registry, context: AppContext, name: str, payload: Dict[str, Any]
) -> ToolResponse:
    """Execute tool using a dedicated event loop."""

    import asyncio

    async def _call() -> ToolResponse:
        return await tool_registry.execute(name, payload, context)

    return asyncio.run(_call())
