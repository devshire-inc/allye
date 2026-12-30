# SPDX-License-Identifier: Elastic-2.0
"""Allye Todo prompt - list pending TODOs."""

from __future__ import annotations

from typing import Any, Dict, List

from allye_mcp.application.prompt_base import (
    Prompt,
    PromptArgument,
    PromptMessage,
    PromptResult,
)


class AllyeTodoPrompt(Prompt):
    """Prompt to list pending TODOs."""

    name = "todo"
    description = "List my pending TODOs"
    arguments: List[PromptArgument] = []

    def get_messages(self, arguments: Dict[str, Any]) -> PromptResult:
        instruction = """List my pending TODOs.

**Instructions:**
1. Use `mcp__allye__productivity` with `action: todo_list`
2. Present TODOs in a clear format:
   - Title
   - Priority (highlight urgent/high)
   - Status
   - Planned day (`scheduled_for`) and linked spec (if set)
3. Group by priority or status if there are many
4. Show a count of total pending items
5. Mention any overdue items
6. For a planning view use `bucket` (today, upcoming, someday, logbook) with
   `timezone`, or `action: todo_buckets` for the counts; use `spec_key` to list
   the TODOs of a spec

TODOs are personal, never shared: do not pass `team_id`.

Tip: Use /allye:todo-add to create a new TODO."""

        return PromptResult(
            description="List pending TODOs",
            messages=[PromptMessage(role="user", text=instruction)],
        )
