# SPDX-License-Identifier: Elastic-2.0
"""Health check tool."""

from __future__ import annotations

from allye_mcp.application.presenters import key_value
from allye_mcp.application.tool_base import Tool, ToolRequest
from allye_mcp.infrastructure.context import AppContext


class _HealthRequest(ToolRequest):
    pass


class HealthTool(Tool):
    name = "allye_health_check"
    description = "Check if Allye API is healthy and accessible."
    request_model = _HealthRequest

    def __init__(self, context: AppContext):
        self._context = context

    async def run(self, payload: ToolRequest, context: AppContext):
        api_health = self._context.api_client.get_health() or {}
        return key_value(
            "Allye API Health",
            status=str(api_health.get("status", "unknown")),
        )
