"""Unit tests for allye_mcp.domain.intelligence.IntelligenceService."""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest

from allye_mcp.domain.intelligence import IntelligenceService
from allye_mcp.infrastructure.auth.errors import McpHttpError


@pytest.fixture()
def intel_svc():
    api = MagicMock()
    logger = MagicMock()
    return IntelligenceService(api=api, logger=logger)


class TestSaveMemory:
    async def test_saves_memory(self, intel_svc):
        intel_svc.api.save_memory.return_value = {"memoryId": "m1", "action": "created"}
        result = await intel_svc.save_memory(
            title="Decision",
            content="We chose Redis",
            tags=["architecture"],
        )
        assert result == {"memoryId": "m1", "action": "created"}
        call_args = intel_svc.api.save_memory.call_args[0][0]
        assert call_args["title"] == "Decision"
        assert call_args["content"] == "We chose Redis"
        assert call_args["tags"] == ["architecture"]

    async def test_strips_whitespace(self, intel_svc):
        intel_svc.api.save_memory.return_value = {"memoryId": "m1"}
        await intel_svc.save_memory(
            title="  Title  ",
            content="  Content  ",
            tags=["  tag1  ", "tag2"],
        )
        call_args = intel_svc.api.save_memory.call_args[0][0]
        assert call_args["title"] == "Title"
        assert call_args["content"] == "Content"
        assert call_args["tags"] == ["tag1", "tag2"]

    async def test_payload_has_no_entity_ids(self, intel_svc):
        intel_svc.api.save_memory.return_value = {"memoryId": "m1"}
        await intel_svc.save_memory(title="T", content="C", tags=["t"])
        call_args = intel_svc.api.save_memory.call_args[0][0]
        assert "documentationItemId" not in call_args

    async def test_raises_on_empty_title(self, intel_svc):
        with pytest.raises(ValueError, match="title is required"):
            await intel_svc.save_memory(title="", content="C", tags=["t"])

    async def test_raises_on_whitespace_title(self, intel_svc):
        with pytest.raises(ValueError, match="title is required"):
            await intel_svc.save_memory(title="   ", content="C", tags=["t"])

    async def test_raises_on_none_title(self, intel_svc):
        with pytest.raises(ValueError, match="title is required"):
            await intel_svc.save_memory(title=None, content="C", tags=["t"])

    async def test_raises_on_empty_content(self, intel_svc):
        with pytest.raises(ValueError, match="content is required"):
            await intel_svc.save_memory(title="T", content="", tags=["t"])

    async def test_raises_on_whitespace_content(self, intel_svc):
        with pytest.raises(ValueError, match="content is required"):
            await intel_svc.save_memory(title="T", content="   ", tags=["t"])

    async def test_raises_on_empty_tags(self, intel_svc):
        with pytest.raises(ValueError, match="tags is required"):
            await intel_svc.save_memory(title="T", content="C", tags=[])

    async def test_raises_on_non_list_tags(self, intel_svc):
        with pytest.raises(ValueError, match="tags is required"):
            await intel_svc.save_memory(title="T", content="C", tags="not-a-list")

    async def test_raises_on_none_tags(self, intel_svc):
        with pytest.raises(ValueError, match="tags is required"):
            await intel_svc.save_memory(title="T", content="C", tags=None)

    async def test_filters_empty_tags(self, intel_svc):
        intel_svc.api.save_memory.return_value = {"memoryId": "m1"}
        await intel_svc.save_memory(
            title="T",
            content="C",
            tags=["valid", "", "  ", "also-valid"],
        )
        call_args = intel_svc.api.save_memory.call_args[0][0]
        assert call_args["tags"] == ["valid", "also-valid"]

    # TEMA-2113: optional sector in save payload (scope is derived server-side)
    async def test_passes_sector_when_provided(self, intel_svc):
        intel_svc.api.save_memory.return_value = {"memoryId": "m1"}
        await intel_svc.save_memory(
            title="T", content="C", tags=["t"], sector="decisions"
        )
        call_args = intel_svc.api.save_memory.call_args[0][0]
        assert call_args["sector"] == "decisions"

    async def test_omits_sector_when_none(self, intel_svc):
        intel_svc.api.save_memory.return_value = {"memoryId": "m1"}
        await intel_svc.save_memory(title="T", content="C", tags=["t"])
        call_args = intel_svc.api.save_memory.call_args[0][0]
        assert "sector" not in call_args

    async def test_save_never_sends_scope(self, intel_svc):
        intel_svc.api.save_memory.return_value = {"memoryId": "m1"}
        await intel_svc.save_memory(
            title="T", content="C", tags=["t"], sector="sessions"
        )
        call_args = intel_svc.api.save_memory.call_args[0][0]
        assert "scope" not in call_args


class TestSearchMemories:
    async def test_searches(self, intel_svc):
        intel_svc.api.search_memories.return_value = [
            {"id": "m1", "title": "Result", "similarity": 0.9}
        ]
        result = await intel_svc.search_memories(query="auth")
        assert len(result) == 1
        assert result[0]["id"] == "m1"

    async def test_passes_query_and_limit(self, intel_svc):
        intel_svc.api.search_memories.return_value = []
        await intel_svc.search_memories(query="test", limit=3)
        call_args = intel_svc.api.search_memories.call_args[0][0]
        assert call_args["query"] == "test"
        assert call_args["limit"] == 3

    async def test_default_limit_is_5(self, intel_svc):
        intel_svc.api.search_memories.return_value = []
        await intel_svc.search_memories(query="test")
        call_args = intel_svc.api.search_memories.call_args[0][0]
        assert call_args["limit"] == 5

    async def test_passes_tags_filter(self, intel_svc):
        intel_svc.api.search_memories.return_value = []
        await intel_svc.search_memories(query="test", tags=["arch", "  design  "])
        call_args = intel_svc.api.search_memories.call_args[0][0]
        assert call_args["tags"] == ["arch", "design"]

    async def test_omits_tags_when_none(self, intel_svc):
        intel_svc.api.search_memories.return_value = []
        await intel_svc.search_memories(query="test")
        call_args = intel_svc.api.search_memories.call_args[0][0]
        assert "tags" not in call_args

    async def test_raises_on_empty_query(self, intel_svc):
        with pytest.raises(ValueError, match="query is required"):
            await intel_svc.search_memories(query="")

    async def test_raises_on_whitespace_query(self, intel_svc):
        with pytest.raises(ValueError, match="query is required"):
            await intel_svc.search_memories(query="   ")

    async def test_raises_on_none_query(self, intel_svc):
        with pytest.raises(ValueError, match="query is required"):
            await intel_svc.search_memories(query=None)

    async def test_strips_query_whitespace(self, intel_svc):
        intel_svc.api.search_memories.return_value = []
        await intel_svc.search_memories(query="  auth  ")
        call_args = intel_svc.api.search_memories.call_args[0][0]
        assert call_args["query"] == "auth"

    async def test_returns_empty_list_for_none(self, intel_svc):
        intel_svc.api.search_memories.return_value = None
        result = await intel_svc.search_memories(query="test")
        assert result == []

    async def test_passes_enrich_with_graph_true(self, intel_svc):
        intel_svc.api.search_memories.return_value = []
        await intel_svc.search_memories(query="test", include_graph=True)
        call_args = intel_svc.api.search_memories.call_args[0][0]
        assert call_args["enrich_with_graph"] is True

    async def test_omits_enrich_with_graph_when_false(self, intel_svc):
        intel_svc.api.search_memories.return_value = []
        await intel_svc.search_memories(query="test")
        call_args = intel_svc.api.search_memories.call_args[0][0]
        assert "enrich_with_graph" not in call_args

    async def test_passes_graph_depth_when_not_default(self, intel_svc):
        intel_svc.api.search_memories.return_value = []
        await intel_svc.search_memories(query="test", include_graph=True, graph_depth=3)
        call_args = intel_svc.api.search_memories.call_args[0][0]
        assert call_args["graph_depth"] == 3

    async def test_omits_graph_depth_when_default(self, intel_svc):
        intel_svc.api.search_memories.return_value = []
        await intel_svc.search_memories(query="test", include_graph=True, graph_depth=1)
        call_args = intel_svc.api.search_memories.call_args[0][0]
        assert "graph_depth" not in call_args

    async def test_passes_return_content_true(self, intel_svc):
        intel_svc.api.search_memories.return_value = []
        await intel_svc.search_memories(query="test", return_content=True)
        call_args = intel_svc.api.search_memories.call_args[0][0]
        assert call_args["return_content"] is True

    async def test_omits_return_content_when_false(self, intel_svc):
        intel_svc.api.search_memories.return_value = []
        await intel_svc.search_memories(query="test")
        call_args = intel_svc.api.search_memories.call_args[0][0]
        assert "return_content" not in call_args

    # TEMA-2113: sector/scope filters in search payload
    async def test_passes_sector_filter(self, intel_svc):
        intel_svc.api.search_memories.return_value = []
        await intel_svc.search_memories(query="test", sector="patterns")
        call_args = intel_svc.api.search_memories.call_args[0][0]
        assert call_args["sector"] == "patterns"

    async def test_passes_scope_filter(self, intel_svc):
        intel_svc.api.search_memories.return_value = []
        await intel_svc.search_memories(query="test", scope="personal")
        call_args = intel_svc.api.search_memories.call_args[0][0]
        assert call_args["scope"] == "personal"

    async def test_omits_sector_and_scope_when_none(self, intel_svc):
        intel_svc.api.search_memories.return_value = []
        await intel_svc.search_memories(query="test")
        call_args = intel_svc.api.search_memories.call_args[0][0]
        assert "sector" not in call_args
        assert "scope" not in call_args


class TestGetMemoryGraph:
    async def test_calls_api_with_memory_id(self, intel_svc):
        intel_svc.api.get_memory_graph.return_value = {
            "rootMemoryId": "abc",
            "nodes": [],
            "edges": [],
            "stats": {},
        }
        await intel_svc.get_memory_graph(memory_id="abc")
        intel_svc.api.get_memory_graph.assert_called_once()
        call_args = intel_svc.api.get_memory_graph.call_args
        assert call_args[0][0] == "abc"

    async def test_strips_whitespace_memory_id(self, intel_svc):
        intel_svc.api.get_memory_graph.return_value = {
            "rootMemoryId": "abc",
            "nodes": [],
            "edges": [],
            "stats": {},
        }
        await intel_svc.get_memory_graph(memory_id="  abc  ")
        call_args = intel_svc.api.get_memory_graph.call_args
        assert call_args[0][0] == "abc"

    async def test_passes_depth(self, intel_svc):
        intel_svc.api.get_memory_graph.return_value = {
            "nodes": [],
            "edges": [],
            "stats": {},
        }
        await intel_svc.get_memory_graph(memory_id="abc", depth=3)
        call_kwargs = intel_svc.api.get_memory_graph.call_args[1]
        assert call_kwargs["depth"] == 3

    async def test_passes_relation_types(self, intel_svc):
        intel_svc.api.get_memory_graph.return_value = {
            "nodes": [],
            "edges": [],
            "stats": {},
        }
        await intel_svc.get_memory_graph(
            memory_id="abc", relation_types=["extends", "depends_on"]
        )
        call_kwargs = intel_svc.api.get_memory_graph.call_args[1]
        assert call_kwargs["relation_types"] == ["extends", "depends_on"]

    async def test_passes_include_invalidated_true(self, intel_svc):
        intel_svc.api.get_memory_graph.return_value = {
            "nodes": [],
            "edges": [],
            "stats": {},
        }
        await intel_svc.get_memory_graph(memory_id="abc", include_invalidated=True)
        call_kwargs = intel_svc.api.get_memory_graph.call_args[1]
        assert call_kwargs["include_invalidated"] is True

    async def test_returns_dict_with_nodes_and_edges(self, intel_svc):
        expected = {
            "rootMemoryId": "abc",
            "nodes": [{"id": "abc", "depth": 0}],
            "edges": [],
            "stats": {"totalNodes": 1},
        }
        intel_svc.api.get_memory_graph.return_value = expected
        result = await intel_svc.get_memory_graph(memory_id="abc")
        assert result == expected

    async def test_raises_on_empty_memory_id(self, intel_svc):
        with pytest.raises(ValueError, match="memory_id is required"):
            await intel_svc.get_memory_graph(memory_id="")

    async def test_raises_on_whitespace_memory_id(self, intel_svc):
        with pytest.raises(ValueError, match="memory_id is required"):
            await intel_svc.get_memory_graph(memory_id="   ")


class TestGetMemoryRelations:
    async def test_calls_api_with_memory_id(self, intel_svc):
        intel_svc.api.get_memory_relations.return_value = {
            "memoryId": "abc",
            "outgoing": [],
            "incoming": [],
        }
        await intel_svc.get_memory_relations(memory_id="abc")
        intel_svc.api.get_memory_relations.assert_called_once()
        call_args = intel_svc.api.get_memory_relations.call_args
        assert call_args[0][0] == "abc"

    async def test_default_direction_is_both(self, intel_svc):
        intel_svc.api.get_memory_relations.return_value = {
            "memoryId": "abc",
            "outgoing": [],
            "incoming": [],
        }
        await intel_svc.get_memory_relations(memory_id="abc")
        call_kwargs = intel_svc.api.get_memory_relations.call_args[1]
        assert call_kwargs["direction"] == "both"

    async def test_passes_direction_outgoing(self, intel_svc):
        intel_svc.api.get_memory_relations.return_value = {
            "memoryId": "abc",
            "outgoing": [],
            "incoming": [],
        }
        await intel_svc.get_memory_relations(memory_id="abc", direction="outgoing")
        call_kwargs = intel_svc.api.get_memory_relations.call_args[1]
        assert call_kwargs["direction"] == "outgoing"

    async def test_passes_relation_types(self, intel_svc):
        intel_svc.api.get_memory_relations.return_value = {
            "memoryId": "abc",
            "outgoing": [],
            "incoming": [],
        }
        await intel_svc.get_memory_relations(
            memory_id="abc", relation_types=["extends"]
        )
        call_kwargs = intel_svc.api.get_memory_relations.call_args[1]
        assert call_kwargs["relation_types"] == ["extends"]

    async def test_returns_dict_with_outgoing_incoming(self, intel_svc):
        expected = {
            "memoryId": "abc",
            "outgoing": [{"relationType": "extends"}],
            "incoming": [],
        }
        intel_svc.api.get_memory_relations.return_value = expected
        result = await intel_svc.get_memory_relations(memory_id="abc")
        assert result == expected

    async def test_raises_on_empty_memory_id(self, intel_svc):
        with pytest.raises(ValueError, match="memory_id is required"):
            await intel_svc.get_memory_relations(memory_id="")

    async def test_raises_on_whitespace_memory_id(self, intel_svc):
        with pytest.raises(ValueError, match="memory_id is required"):
            await intel_svc.get_memory_relations(memory_id="   ")


class TestListRelocationCandidates:
    async def test_calls_api_with_defaults(self, intel_svc):
        intel_svc.api.list_relocation_candidates.return_value = {
            "candidates": [],
            "total": 0,
            "alreadyPrompted": False,
        }
        result = await intel_svc.list_relocation_candidates()
        intel_svc.api.list_relocation_candidates.assert_called_once_with(
            limit=20, offset=0
        )
        assert result["alreadyPrompted"] is False

    async def test_passes_limit_and_offset(self, intel_svc):
        intel_svc.api.list_relocation_candidates.return_value = {
            "candidates": [],
            "total": 0,
            "alreadyPrompted": False,
        }
        await intel_svc.list_relocation_candidates(limit=5, offset=10)
        intel_svc.api.list_relocation_candidates.assert_called_once_with(
            limit=5, offset=10
        )


class TestApplyRelocations:
    async def test_calls_api_with_relocations(self, intel_svc):
        intel_svc.api.apply_relocations.return_value = {"results": []}
        relocations = [{"memoryId": "m1", "sector": "decisions"}]
        result = await intel_svc.apply_relocations(relocations)
        intel_svc.api.apply_relocations.assert_called_once_with(relocations)
        assert result == {"results": []}

    async def test_raises_on_empty_relocations(self, intel_svc):
        with pytest.raises(ValueError, match="relocations is required"):
            await intel_svc.apply_relocations([])

    async def test_raises_on_none_relocations(self, intel_svc):
        with pytest.raises(ValueError, match="relocations is required"):
            await intel_svc.apply_relocations(None)


class TestDismissRelocation:
    async def test_calls_api(self, intel_svc):
        intel_svc.api.dismiss_relocation.return_value = {"dismissed": True}
        result = await intel_svc.dismiss_relocation()
        intel_svc.api.dismiss_relocation.assert_called_once()
        assert result == {"dismissed": True}


# ---------------------------------------------------------------------------
# TEMA-2108: pinned preferences briefing (GET /memories/preferences)
# ---------------------------------------------------------------------------


class TestGetPreferencesBriefing:
    async def test_calls_api(self, intel_svc):
        intel_svc.api.get_preferences.return_value = {"items": []}
        result = await intel_svc.get_preferences_briefing()
        intel_svc.api.get_preferences.assert_called_once()
        assert result == {"items": []}

    async def test_returns_items(self, intel_svc):
        intel_svc.api.get_preferences.return_value = {
            "items": [
                {
                    "id": "p1",
                    "title": "Preferred stack",
                    "content": "Uses bun over npm.",
                    "tags": ["tooling"],
                    "createdAt": "2026-01-01T00:00:00Z",
                    "updatedAt": "2026-01-01T00:00:00Z",
                }
            ]
        }
        result = await intel_svc.get_preferences_briefing()
        assert result["items"][0]["title"] == "Preferred stack"


class TestSaveMemoryAmbiguous:
    async def test_ambiguous_resend_uses_identical_payload_and_marks_first_id(
        self, intel_svc
    ):
        from allye_mcp.infrastructure.auth.errors import McpHttpError

        first = McpHttpError(503, "ALLYE_API_TIMEOUT", "t", request_id="r1")
        intel_svc.api.save_memory.side_effect = [first, {"memoryId": "m1"}]
        result, first_id = await intel_svc.save_memory_with_retry(
            title="T", content="C", tags=["t"], team_id="team-1"
        )
        assert result == {"memoryId": "m1"}
        assert first_id == "r1"
        assert intel_svc.api.save_memory.call_count == 2
        first_call, second_call = intel_svc.api.save_memory.call_args_list
        assert first_call == second_call

    async def test_outcome_unknown_when_resend_also_fails(self, intel_svc):
        from allye_mcp.infrastructure.auth.errors import McpHttpError

        intel_svc.api.save_memory.side_effect = [
            McpHttpError(503, "ALLYE_API_TIMEOUT", "t", request_id="r1"),
            McpHttpError(503, "ALLYE_API_TIMEOUT", "t", request_id="r2"),
        ]
        with pytest.raises(McpHttpError) as exc:
            await intel_svc.save_memory(title="T", content="C", tags=["t"])
        assert "outcome unknown" in exc.value.message.lower()
        assert "not saved" not in exc.value.message.lower()
        assert intel_svc.api.save_memory.call_count == 2

    @pytest.mark.parametrize(
        "second",
        [
            McpHttpError(403, "MCP_INSUFFICIENT_SCOPE", "no scope", "mcp:tools"),
            McpHttpError(401, "MCP_GRANT_INVALID", "expired"),
        ],
    )
    async def test_ambiguous_resend_401_403_propagate_unchanged(
        self, intel_svc, second
    ):
        intel_svc.api.save_memory.side_effect = [
            McpHttpError(503, "ALLYE_API_TIMEOUT", "t", request_id="r1"),
            second,
        ]
        with pytest.raises(McpHttpError) as exc:
            await intel_svc.save_memory(title="T", content="C", tags=["t"])
        assert exc.value is second

    async def test_ambiguous_resend_non_ambiguous_503_is_outcome_unknown(
        self, intel_svc
    ):
        intel_svc.api.save_memory.side_effect = [
            McpHttpError(503, "ALLYE_API_TIMEOUT", "t", request_id="r1"),
            McpHttpError(503, "MCP_AUTH_UNAVAILABLE", "a", request_id="r2"),
        ]
        with pytest.raises(McpHttpError) as exc:
            await intel_svc.save_memory(title="T", content="C", tags=["t"])
        assert exc.value.status_code == 503
        assert "outcome unknown" in exc.value.message.lower()
        assert "not saved" not in exc.value.message.lower()
        assert "is safe" not in exc.value.message

    @pytest.mark.parametrize("boom", [RuntimeError("boom"), ValueError("bad")])
    async def test_ambiguous_resend_unexpected_error_is_outcome_unknown(
        self, intel_svc, boom
    ):
        intel_svc.api.save_memory.side_effect = [
            McpHttpError(503, "ALLYE_API_TIMEOUT", "t", request_id="r1"),
            boom,
        ]
        with pytest.raises(McpHttpError) as exc:
            await intel_svc.save_memory(title="T", content="C", tags=["t"])
        assert "outcome unknown" in exc.value.message.lower()
        assert "r1" in exc.value.message
        assert "not saved" not in exc.value.message.lower()
        assert "boom" not in exc.value.message


class TestMemoryReads:
    """ALY-39.1: get/list go through the request context with the team."""

    async def test_get_memory_strips_id_and_forwards_team(self, intel_svc):
        intel_svc.api.get_memory.return_value = {"id": "m1"}
        result = await intel_svc.get_memory(memory_id=" m1 ", team_id="t1")
        assert result == {"id": "m1"}
        intel_svc.api.get_memory.assert_called_once_with("m1", team_id="t1")

    async def test_get_memory_requires_id(self, intel_svc):
        with pytest.raises(ValueError, match="memory_id"):
            await intel_svc.get_memory(memory_id="  ")
        intel_svc.api.get_memory.assert_not_called()

    async def test_get_memory_without_team_sends_none(self, intel_svc):
        await intel_svc.get_memory(memory_id="m1")
        intel_svc.api.get_memory.assert_called_once_with("m1")

    async def test_list_memories_maps_page_size_to_limit(self, intel_svc):
        intel_svc.api.list_memories.return_value = {"memories": []}
        await intel_svc.list_memories(
            page_size=50,
            offset=5,
            query="auth",
            tags=["a"],
            include_team=True,
            team_id="t1",
        )
        intel_svc.api.list_memories.assert_called_once_with(
            limit=50,
            offset=5,
            query="auth",
            tags=["a"],
            include_team=True,
            team_id="t1",
        )

    async def test_list_memories_always_sends_a_bounded_limit(self, intel_svc):
        intel_svc.api.list_memories.return_value = []
        await intel_svc.list_memories()
        intel_svc.api.list_memories.assert_called_once_with(limit=20, offset=0)


class TestOutcomeUnknownWording:
    async def test_says_resend_already_applied_and_promises_no_safe_retry(
        self, intel_svc
    ):
        intel_svc.api.save_memory.side_effect = [
            McpHttpError(503, "ALLYE_API_TIMEOUT", "t", request_id="r1"),
            McpHttpError(503, "ALLYE_API_TIMEOUT", "t", request_id="r2"),
        ]
        with pytest.raises(McpHttpError) as exc:
            await intel_svc.save_memory(title="T", content="C", tags=["t"])
        message = exc.value.message
        lowered = message.lower()
        assert "outcome unknown" in lowered
        assert "automatic re-send" in message
        assert "re-send" in lowered and "already" in lowered
        assert "r1" in message and "r2" in message
        assert "not saved" not in lowered
        assert "is safe" not in lowered
        assert "deduplicated" not in lowered
        assert "safe to retry" not in lowered


class TestSaveResponseExtraFields:
    async def test_response_with_warnings_field_parses(self, intel_svc):
        payload = {"memoryId": "m1", "action": "created", "warnings": ["x"]}
        intel_svc.api.save_memory.return_value = payload
        result = await intel_svc.save_memory(title="T", content="C", tags=["t"])
        assert result == payload
