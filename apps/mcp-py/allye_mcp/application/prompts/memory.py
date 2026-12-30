# SPDX-License-Identifier: Elastic-2.0
"""Allye Memory prompt - save content to semantic memory."""

from __future__ import annotations

from typing import Any, Dict, List

from allye_mcp.application.prompt_base import (
    Prompt,
    PromptArgument,
    PromptMessage,
    PromptResult,
)


class AllyeMemoryPrompt(Prompt):
    """Prompt to save content to Allye semantic memory."""

    name = "memory"
    description = "Save content to Allye semantic memory for future reference"
    arguments: List[PromptArgument] = [
        PromptArgument(
            name="content",
            description="The content to save (optional - will summarize conversation if empty)",
            required=False,
        ),
    ]

    def get_messages(self, arguments: Dict[str, Any]) -> PromptResult:
        content = arguments.get("content", "")

        if not content:
            # No content provided - instruct to summarize the conversation
            instruction = """Summarize and save our conversation to Allye semantic memory \
using the `mcp__allye__intelligence` tool with `action: memory_save`.

**Instructions:**
1. Analyze the conversation above and identify the key decisions, learnings, or outcomes
2. Create a concise but comprehensive summary of what was discussed and decided
3. Create an appropriate title that captures the main topic
4. Generate relevant tags (at least 2-3 tags) based on the topics covered
5. Choose the `sector` among: decisions, sessions, patterns, incidents, plans, \
knowledge, preferences. Examples: technical decision -> decisions; session \
state/next steps -> sessions; user preference -> preferences. The scope is \
derived automatically from the sector (sessions/preferences = personal; \
others = team)
6. Save using memory_save action
7. Confirm once saved successfully

Focus on capturing information that would be useful to recall in future conversations."""

            return PromptResult(
                description="Summarize and save conversation to Allye memory",
                messages=[PromptMessage(role="user", text=instruction)],
            )

        instruction = f"""Save the following content to Allye semantic memory using \
the `mcp__allye__intelligence` tool with `action: memory_save`.

**Content to save:**
{content}

**Instructions:**
1. Create an appropriate title that summarizes the content
2. Generate relevant tags (at least 2-3 tags)
3. Choose the `sector` among: decisions, sessions, patterns, incidents, plans, \
knowledge, preferences. Examples: technical decision -> decisions; session \
state/next steps -> sessions; user preference -> preferences. The scope is \
derived automatically from the sector (sessions/preferences = personal; \
others = team)
4. Use the content as provided for the memory content field
5. Confirm once saved successfully"""

        return PromptResult(
            description="Save content to Allye semantic memory",
            messages=[PromptMessage(role="user", text=instruction)],
        )
