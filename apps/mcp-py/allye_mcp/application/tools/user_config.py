# SPDX-License-Identifier: Elastic-2.0
"""Deprecated ``user_config`` tool: a stub that returns no data ([BR-03])."""

from __future__ import annotations

import json
from typing import ClassVar, Literal, Optional

from pydantic import ConfigDict, Field

from allye_mcp.application.presenters import text
from allye_mcp.application.tool_base import (
    MarkdownStr,
    TitleStr,
    Tool,
    ToolRequest,
    UUIDStr,
)
from allye_mcp.domain.user_config import DEPRECATION_WARNING
from allye_mcp.infrastructure.context import AppContext

UserConfigAction = Literal["create", "list", "get", "update", "delete", "help"]

ACTION_FIELD_DESCRIPTION = (
    "Deprecated and ignored: every action returns no data. "
    "Use `memory_preferences` for preferences."
)


class UserConfigRequest(ToolRequest):
    model_config = ConfigDict(extra="forbid")

    action: UserConfigAction = Field(description=ACTION_FIELD_DESCRIPTION)
    id: Optional[UUIDStr] = Field(default=None, description="Document ID (UUID).")
    name: Optional[TitleStr] = Field(default=None, description="Document name.")
    content: Optional[MarkdownStr] = Field(
        default=None, description="Content in Markdown/JSON."
    )
    mode_id: Optional[UUIDStr] = Field(
        default=None, description="Associated mode ID (UUID)."
    )
    is_default: Optional[bool] = Field(
        default=None, description="Marks the document as default."
    )
    metadata: Optional[MarkdownStr] = Field(
        default=None, description="Structured document metadata (Markdown)."
    )
    limit: int = Field(default=20, ge=1, le=100, description="Listing limit.")
    offset: int = Field(default=0, ge=0, description="Listing offset.")
    return_content: Optional[bool] = Field(
        default=None, description="Return full content."
    )
    team_id: Optional[UUIDStr] = Field(
        default=None, description="Associated team ID (UUID)."
    )


class UserConfigTool(Tool):
    name = "user_config"
    description = (
        "Deprecated: returns no data. Use `memory_preferences` for preferences."
    )
    request_model = UserConfigRequest
    reject_unknown_fields: ClassVar[bool] = True

    def __init__(self, context: AppContext):
        self._context = context

    async def run(self, payload: UserConfigRequest, context: AppContext):
        # No API call and no team resolution: old clients get empty data.
        self._context.logger.info("user_config stub called")
        return text(
            f"⚠️ {DEPRECATION_WARNING}\n\n```json\n"
            + json.dumps({"data": []})
            + "\n```"
        )
