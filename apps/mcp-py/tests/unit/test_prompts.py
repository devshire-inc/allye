# SPDX-License-Identifier: Elastic-2.0
"""Tests for individual prompt implementations."""

from __future__ import annotations

from allye_mcp.application.prompt_base import PromptResult
from allye_mcp.application.prompts.api import AllyeApiPrompt
from allye_mcp.application.prompts.memory import AllyeMemoryPrompt
from allye_mcp.application.prompts.mine import AllyeMinePrompt
from allye_mcp.application.prompts.todo import AllyeTodoPrompt
from allye_mcp.application.prompts.todo_add import AllyeTodoAddPrompt


class TestAllyeTodoPrompt:
    """Test todo list prompt."""

    def test_name(self):
        p = AllyeTodoPrompt()
        assert p.name == "todo"

    def test_no_arguments(self):
        assert AllyeTodoPrompt().arguments == []

    def test_returns_prompt_result(self):
        result = AllyeTodoPrompt().get_messages({})
        assert isinstance(result, PromptResult)
        assert "todo_list" in result.messages[0].text


class TestAllyeApiPrompt:
    """Test API catalog prompt."""

    def test_name(self):
        assert AllyeApiPrompt().name == "api"

    def test_has_query_argument(self):
        p = AllyeApiPrompt()
        assert len(p.arguments) == 1
        assert p.arguments[0].name == "query"

    def test_with_query(self):
        result = AllyeApiPrompt().get_messages({"query": "users"})
        assert "users" in result.messages[0].text
        assert "api_catalog_search" in result.messages[0].text

    def test_without_query(self):
        result = AllyeApiPrompt().get_messages({})
        assert "api_catalog_list" in result.messages[0].text

    def test_schema_includes_arguments(self):
        schema = AllyeApiPrompt().schema()
        assert "arguments" in schema
        assert schema["arguments"][0]["name"] == "query"


class TestAllyeMemoryPrompt:
    """Test memory prompt."""

    def test_name(self):
        assert AllyeMemoryPrompt().name == "memory"

    def test_has_content_argument(self):
        p = AllyeMemoryPrompt()
        assert len(p.arguments) == 1
        assert p.arguments[0].name == "content"
        assert p.arguments[0].required is False

    def test_with_content(self):
        result = AllyeMemoryPrompt().get_messages({"content": "Save this"})
        text = result.messages[0].text
        assert "Save this" in text
        assert "memory_save" in text

    def test_without_content(self):
        result = AllyeMemoryPrompt().get_messages({})
        text = result.messages[0].text
        assert "Summarize" in text
        assert "memory_save" in text

    def test_empty_content_triggers_summarize(self):
        result = AllyeMemoryPrompt().get_messages({"content": ""})
        assert "Summarize" in result.messages[0].text

    # TEMA-2115: both branches instruct choosing one of the 7 sectors
    def test_both_branches_cite_the_seven_sectors(self):
        sectors = [
            "decisions",
            "sessions",
            "patterns",
            "incidents",
            "plans",
            "knowledge",
            "preferences",
        ]
        for args in ({}, {"content": "Save this"}):
            text = AllyeMemoryPrompt().get_messages(args).messages[0].text
            for sector in sectors:
                assert sector in text, f"missing sector {sector!r} for args {args!r}"
            assert "derived" in text.lower()


class TestAllyeMinePrompt:
    """Test mine (my tasks and specs) prompt."""

    def test_name(self):
        assert AllyeMinePrompt().name == "mine"

    def test_returns_prompt_result(self):
        result = AllyeMinePrompt().get_messages({})
        assert isinstance(result, PromptResult)
        assert len(result.messages) >= 1

    def test_uses_tasks_and_specs(self):
        text = AllyeMinePrompt().get_messages({}).messages[0].text
        assert "task_mine" in text
        assert "spec_list" in text and "in_review" in text
        assert "work_items" not in text


class TestAllyeTodoAddPrompt:
    """Test todo add prompt."""

    def test_name(self):
        assert AllyeTodoAddPrompt().name == "todo-add"

    def test_returns_prompt_result(self):
        result = AllyeTodoAddPrompt().get_messages({})
        assert isinstance(result, PromptResult)


class TestTodoPromptsV2:
    """ALY-146: prompts describe scheduling, views, spec link and checklist."""

    def test_list_prompt_mentions_views_spec_and_personal(self):
        text = AllyeTodoPrompt().get_messages({}).messages[0].text
        for word in ("todo_buckets", "bucket", "spec_key", "personal"):
            assert word in text

    def test_add_prompt_mentions_schedule_spec_and_checklist(self):
        text = AllyeTodoAddPrompt().get_messages({}).messages[0].text
        for word in ("scheduled_for", "spec_key", "checklist", "personal"):
            assert word in text
