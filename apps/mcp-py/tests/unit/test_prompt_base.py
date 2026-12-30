# SPDX-License-Identifier: Elastic-2.0
"""Tests for allye_mcp.application.prompt_base."""

from __future__ import annotations

from typing import Any, Dict

from allye_mcp.application.prompt_base import (
    Prompt,
    PromptArgument,
    PromptMessage,
    PromptResult,
)

# ── PromptArgument ─────────────────────────────────────────────────────


class TestPromptArgument:
    """Test PromptArgument dataclass."""

    def test_defaults(self):
        arg = PromptArgument(name="q", description="query")
        assert arg.name == "q"
        assert arg.description == "query"
        assert arg.required is False

    def test_required_flag(self):
        arg = PromptArgument(name="q", description="query", required=True)
        assert arg.required is True


# ── PromptMessage ──────────────────────────────────────────────────────


class TestPromptMessage:
    """Test PromptMessage dataclass."""

    def test_to_dict(self):
        msg = PromptMessage(role="user", text="hello")
        d = msg.to_dict()
        assert d["role"] == "user"
        assert d["content"]["type"] == "text"
        assert d["content"]["text"] == "hello"

    def test_assistant_role(self):
        msg = PromptMessage(role="assistant", text="hi")
        d = msg.to_dict()
        assert d["role"] == "assistant"


# ── PromptResult ───────────────────────────────────────────────────────


class TestPromptResult:
    """Test PromptResult dataclass."""

    def test_to_dict_with_messages(self):
        result = PromptResult(
            messages=[PromptMessage(role="user", text="hello")],
            description="test",
        )
        d = result.to_dict()
        assert len(d["messages"]) == 1
        assert d["description"] == "test"

    def test_to_dict_without_description(self):
        result = PromptResult(messages=[PromptMessage(role="user", text="x")])
        d = result.to_dict()
        assert "description" not in d

    def test_to_dict_empty_messages(self):
        result = PromptResult()
        d = result.to_dict()
        assert d["messages"] == []

    def test_multiple_messages(self):
        result = PromptResult(
            messages=[
                PromptMessage(role="user", text="q"),
                PromptMessage(role="assistant", text="a"),
            ]
        )
        d = result.to_dict()
        assert len(d["messages"]) == 2
        assert d["messages"][0]["role"] == "user"
        assert d["messages"][1]["role"] == "assistant"


# ── Prompt ABC ────────────────────────────────────────────────────────


class TestPromptABC:
    """Test Prompt abstract base class."""

    def _make_prompt(self, with_args=False):
        class DummyPrompt(Prompt):
            name = "dummy"
            description = "A dummy prompt"
            arguments = (
                [PromptArgument(name="q", description="query", required=True)]
                if with_args
                else []
            )

            def get_messages(self, arguments: Dict[str, Any]) -> PromptResult:
                return PromptResult(
                    messages=[PromptMessage(role="user", text="test")],
                    description="test prompt",
                )

        return DummyPrompt()

    def test_schema_without_arguments(self):
        prompt = self._make_prompt(with_args=False)
        schema = prompt.schema()
        assert schema["name"] == "dummy"
        assert schema["description"] == "A dummy prompt"
        assert "arguments" not in schema

    def test_schema_with_arguments(self):
        prompt = self._make_prompt(with_args=True)
        schema = prompt.schema()
        assert len(schema["arguments"]) == 1
        assert schema["arguments"][0]["name"] == "q"
        assert schema["arguments"][0]["required"] is True

    def test_get_messages_returns_prompt_result(self):
        prompt = self._make_prompt()
        result = prompt.get_messages({})
        assert isinstance(result, PromptResult)
        assert len(result.messages) == 1
