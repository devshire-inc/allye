# SPDX-License-Identifier: Elastic-2.0
"""Allye Todo Add prompt - create a TODO from conversation context."""

from __future__ import annotations

from typing import Any, Dict, List

from allye_mcp.application.prompt_base import (
    Prompt,
    PromptArgument,
    PromptMessage,
    PromptResult,
)


class AllyeTodoAddPrompt(Prompt):
    """Prompt to create a TODO from conversation context."""

    name = "todo-add"
    description = "Create a TODO from conversation context"
    arguments: List[PromptArgument] = []

    def get_messages(self, arguments: Dict[str, Any]) -> PromptResult:
        instruction = """Create a TODO based on our conversation.

**Instructions:**
1. Analyze the conversation to identify action items or things to remember
2. Use `mcp__allye__productivity` with `action: todo_create` and:
   - title: A clear, actionable title
   - content: Details and context from our conversation
   - priority: Set appropriately (low, medium, high, urgent)
   - tags: Add relevant tags
   - scheduled_for: Planned day (YYYY-MM-DD), only if the user gave one
   - spec_key: Spec key (e.g. ALY-146) when the TODO belongs to a spec
   - checklist: Short step texts, when the work has clear steps
3. Confirm the TODO was created

TODOs are personal, never shared: do not pass `team_id`."""

        return PromptResult(
            description="Create TODO from conversation",
            messages=[PromptMessage(role="user", text=instruction)],
        )
