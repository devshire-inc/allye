# SPDX-License-Identifier: Elastic-2.0
"""Tests for allye_mcp.application.prompt_registry."""

from __future__ import annotations

from typing import Any, Dict

import pytest

from allye_mcp.application.prompt_base import (
    Prompt,
    PromptArgument,
    PromptMessage,
    PromptResult,
)
from allye_mcp.application.prompt_registry import PromptRegistry
from allye_mcp.application.prompts import build_prompts


class _StubPrompt(Prompt):
    """Minimal prompt for testing the registry."""

    def __init__(self, name: str, has_args: bool = False):
        self.name = name
        self.description = f"Stub: {name}"
        self.arguments = (
            [PromptArgument(name="q", description="query")] if has_args else []
        )

    def get_messages(self, arguments: Dict[str, Any]) -> PromptResult:
        q = arguments.get("q", "default")
        return PromptResult(
            messages=[PromptMessage(role="user", text=f"{self.name}:{q}")],
            description=f"Stub result for {self.name}",
        )


class TestPromptRegistryInit:
    """Test registry construction."""

    def test_registers_prompts(self):
        reg = PromptRegistry([_StubPrompt("a"), _StubPrompt("b")])
        defs = reg.list_definitions()
        assert len(defs) == 2

    def test_raises_on_duplicate_names(self):
        with pytest.raises(ValueError, match="Duplicate prompt name"):
            PromptRegistry([_StubPrompt("dup"), _StubPrompt("dup")])

    def test_empty_registry(self):
        reg = PromptRegistry([])
        assert reg.list_definitions() == []


class TestPromptRegistryListDefinitions:
    """Test list_definitions."""

    def test_returns_schemas(self):
        reg = PromptRegistry([_StubPrompt("alpha", has_args=True)])
        defs = reg.list_definitions()
        assert defs[0]["name"] == "alpha"
        assert "arguments" in defs[0]


class TestPromptRegistryGet:
    """Test get method."""

    def test_gets_known_prompt(self):
        reg = PromptRegistry([_StubPrompt("my_prompt")])
        result = reg.get("my_prompt", {"q": "hello"})
        assert isinstance(result, PromptResult)
        assert result.messages[0].text == "my_prompt:hello"

    def test_raises_on_unknown_prompt(self):
        reg = PromptRegistry([_StubPrompt("known")])
        with pytest.raises(KeyError, match="Unknown prompt 'missing'"):
            reg.get("missing", {})

    def test_passes_arguments_to_prompt(self):
        reg = PromptRegistry([_StubPrompt("p")])
        result = reg.get("p", {"q": "test"})
        assert "p:test" in result.messages[0].text

    def test_default_arguments(self):
        reg = PromptRegistry([_StubPrompt("p")])
        result = reg.get("p", {})
        assert "p:default" in result.messages[0].text


def test_legacy_docs_prompts_are_not_built():
    names = {prompt.name for prompt in build_prompts()}
    assert not {"docs", "docs-create", "docs-search"} & names
