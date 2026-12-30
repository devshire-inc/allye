# SPDX-License-Identifier: Elastic-2.0
"""Allye Mine prompt - list my open tasks and the specs I own in review."""

from __future__ import annotations

from typing import Any, Dict, List

from allye_mcp.application.prompt_base import (
    Prompt,
    PromptArgument,
    PromptMessage,
    PromptResult,
)


class AllyeMinePrompt(Prompt):
    """Prompt to list the current user's open tasks and specs awaiting review."""

    name = "mine"
    description = "List my open tasks and the specs I own that are in review"
    arguments: List[PromptArgument] = []

    def get_messages(self, arguments: Dict[str, Any]) -> PromptResult:
        instruction = """Show what is on my plate in Allye Projects.

**Instructions:**
1. Fetch my open tasks with the `mcp__allye__tasks` tool, \
`action: task_mine`, `include_done: false`.
2. Fetch the specs I own that are waiting for review: list projects with \
`mcp__allye__projects` (`action: project_list`), then for each project call \
`mcp__allye__specs` with `action: spec_list`, `project: <KEY>`, \
`owner_id: "me"`, `status: "in_review"`.
3. Present tasks grouped by status (in_progress, in_review, todo) with key, \
title and spec key; then list the in-review specs with key and title.
4. Highlight blocked tasks and suggest the next one to pick (`task_next`)."""

        return PromptResult(
            description="List my open tasks and specs in review",
            messages=[PromptMessage(role="user", text=instruction)],
        )
