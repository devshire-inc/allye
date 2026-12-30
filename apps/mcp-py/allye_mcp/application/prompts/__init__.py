# SPDX-License-Identifier: Elastic-2.0
"""Prompt implementations for Allye MCP server."""

from __future__ import annotations

from typing import List

from allye_mcp.application.prompt_base import Prompt
from allye_mcp.application.prompts.api import AllyeApiPrompt
from allye_mcp.application.prompts.memory import AllyeMemoryPrompt
from allye_mcp.application.prompts.mine import AllyeMinePrompt
from allye_mcp.application.prompts.todo import AllyeTodoPrompt
from allye_mcp.application.prompts.todo_add import AllyeTodoAddPrompt


def build_prompts() -> List[Prompt]:
    """Build and return all available prompts."""
    return [
        # API
        AllyeApiPrompt(),
        # My work
        AllyeMinePrompt(),
        # Memory
        AllyeMemoryPrompt(),
        # TODOs
        AllyeTodoPrompt(),
        AllyeTodoAddPrompt(),
    ]


__all__ = [
    "build_prompts",
    "AllyeApiPrompt",
    "AllyeMemoryPrompt",
    "AllyeMinePrompt",
    "AllyeTodoPrompt",
    "AllyeTodoAddPrompt",
]
