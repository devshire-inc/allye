# SPDX-License-Identifier: Elastic-2.0
"""Base for tools that expose one pydantic request model per action.

Extracted from the ``skills`` library tool pattern: the input schema is a
``oneOf`` with one branch per action, so each action only advertises its own
fields, and ``execute`` dispatches on ``action`` to ``_handle_<action>``.
"""

from __future__ import annotations

from typing import Any, ClassVar, Dict, List, Type

from pydantic import ValidationError

from allye_mcp.application.tool_base import Tool, ToolRequest, ToolResponse
from allye_mcp.infrastructure.context import AppContext

_SCHEMA_CONTAINERS = ("properties", "$defs", "definitions", "patternProperties")


def compact_schema(schema: Any) -> Any:
    """Drop auto-generated ``title`` keys to keep ``tools/list`` small.

    Field names inside ``properties`` are preserved even when a field is
    literally called ``title``.
    """
    if isinstance(schema, list):
        return [compact_schema(item) for item in schema]
    if not isinstance(schema, dict):
        return schema
    result: Dict[str, Any] = {}
    for key, value in schema.items():
        if key == "title" and isinstance(value, str):
            continue
        if key in _SCHEMA_CONTAINERS and isinstance(value, dict):
            result[key] = {name: compact_schema(sub) for name, sub in value.items()}
        else:
            result[key] = compact_schema(value)
    return result


def format_validation_error(action: str, exc: ValidationError) -> str:
    problems: List[str] = []
    for error in exc.errors():
        location = ".".join(
            str(part) for part in error.get("loc", ()) if part != "action"
        )
        message = str(error.get("msg", "invalid value"))
        if message.startswith("Value error, "):
            message = message[len("Value error, ") :]
        problems.append(f"{location}: {message}" if location else message)
    return f"Invalid arguments for {action}: " + "; ".join(problems)


class ActionTool(Tool):
    """Tool whose actions each have their own request model."""

    request_models: ClassVar[Dict[str, Type[ToolRequest]]] = {}

    @property
    def actions(self) -> List[str]:
        return list(self.request_models)

    def schema(self) -> Dict[str, Any]:
        return {
            "name": self.name,
            "description": self.description,
            "inputSchema": {
                "type": "object",
                "oneOf": [
                    compact_schema(model.model_json_schema())
                    for model in self.request_models.values()
                ],
            },
        }

    def parse(self, raw_arguments: Dict[str, Any]) -> ToolRequest:
        arguments = raw_arguments or {}
        action = arguments.get("action")
        model = self.request_models.get(action) if isinstance(action, str) else None
        if model is None:
            choices = ", ".join(self.request_models)
            received = f" '{action}'" if action else ""
            raise ValueError(
                f"Unsupported {self.name} action{received}. Use one of: {choices}"
            )
        try:
            return model.model_validate(arguments)
        except ValidationError as exc:
            raise ValueError(format_validation_error(str(action), exc)) from None

    async def execute(
        self, raw_arguments: Dict[str, Any], context: AppContext
    ) -> ToolResponse:
        payload = self.parse(raw_arguments)
        return await self.run(payload, context)

    async def run(self, payload: ToolRequest, context: AppContext) -> ToolResponse:
        action = getattr(payload, "action", None)
        handler = getattr(self, f"_handle_{action}", None)
        if handler is None:
            raise NotImplementedError(f"{self.name}: no handler for {action}")
        return await handler(payload, context)


__all__ = ["ActionTool", "compact_schema", "format_validation_error"]
