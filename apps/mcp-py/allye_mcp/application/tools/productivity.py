# SPDX-License-Identifier: Elastic-2.0
"""Productivity tool implementation (TODO operations)."""

from __future__ import annotations

import re
from typing import Annotated, Any, ClassVar, Dict, List, Literal, Optional

from pydantic import ConfigDict, Field, StringConstraints

from allye_mcp.application.presenters import text
from allye_mcp.application.tools._projects_errors import (
    error_text,
    explain_projects_error,
)
from allye_mcp.application.tool_base import (
    MERMAID_HINT,
    CategoryStr,
    DateStr,
    DateTimeStr,
    MarkdownStr,
    TagStr,
    TitleStr,
    Tool,
    ToolRequest,
    UUIDStr,
    normalize_markdown_newlines,
)
from allye_mcp.domain.productivity import ProductivityService
from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.context import AppContext

TodoAction = Literal[
    "todo_create",
    "todo_list",
    "todo_get",
    "todo_update",
    "todo_delete",
    "todo_stats",
    "todo_search",
    "todo_overdue",
    "todo_upcoming",
    "todo_categories",
    "todo_tags",
    "todo_buckets",
    "todo_move",
    "todo_checklist_add",
    "todo_checklist_update",
    "todo_checklist_remove",
    "todo_help",
]

SpecKeyStr = Annotated[str, StringConstraints(min_length=1, max_length=50)]
ShortTextStr = Annotated[str, StringConstraints(min_length=1, max_length=200)]
ChecklistTextStr = Annotated[str, StringConstraints(min_length=1, max_length=200)]

_ALLOWED_PRIORITIES = {"low", "medium", "high", "urgent"}
_ALLOWED_STATUSES = {"pending", "in_progress", "completed", "cancelled"}

_TODO_ACTION_DESCRIPTIONS: Dict[str, str] = {
    "todo_create": "Creates a new TODO.",
    "todo_list": (
        "Lists TODOs. By default returns only pending and in_progress. "
        "To filter by status, use status parameter with values: pending (backlog), in_progress, completed, cancelled. "
        "Use bucket (today, upcoming, someday, logbook) with timezone for a planning view, or spec_key for the open "
        "TODOs of a spec; bucket and status are exclusive."
    ),
    "todo_get": "Gets TODO details and content by ID.",
    "todo_update": "Updates fields of an existing TODO.",
    "todo_delete": "Removes a TODO by ID.",
    "todo_stats": "Returns aggregated TODO statistics.",
    "todo_search": "Searches TODOs by text term.",
    "todo_overdue": "Lists overdue TODOs.",
    "todo_upcoming": "Lists TODOs with upcoming due dates.",
    "todo_categories": "Lists registered categories.",
    "todo_tags": "Lists registered tags.",
    "todo_buckets": (
        "Counts the Today (with now/overdue/later), Upcoming, Someday and Logbook "
        "views; use timezone (IANA) to compute today."
    ),
    "todo_move": (
        "Moves a TODO in your manual order: id plus before_id and/or after_id "
        "(neighbour TODO IDs); closed TODOs must be reopened first."
    ),
    "todo_checklist_add": "Adds a checklist item (id, text) to a TODO.",
    "todo_checklist_update": (
        "Edits or toggles a checklist item (id, item_id, text and/or done)."
    ),
    "todo_checklist_remove": "Removes a checklist item (id, item_id).",
    "todo_help": "Shows supported actions and their uses.",
}


def _todo_action_choices() -> List[str]:
    return list(_TODO_ACTION_DESCRIPTIONS.keys())


def _todo_action_formatted_help() -> str:
    lines = [
        "| **Action** | **Description** |",
        "| --- | --- |",
    ]
    for value, desc in _TODO_ACTION_DESCRIPTIONS.items():
        lines.append(f"| `{value}` | {desc} |")
    return "\n".join(lines)


ACTION_FIELD_DESCRIPTION = (
    "Productivity action (TODO). TODOs are personal, never shared. "
    "Use `todo_help` for what each action does and which parameters it takes."
)

_TODO_PARAMETER_HELP = """

**Rules**
- TODOs are personal, never shared: they belong to you, not to a team. `team_id` is deprecated and ignored on every todo action; no team is sent.
- Other users' TODO ids behave exactly like unknown ids.

**Parameters**
| **Parameter** | **Use** |
| --- | --- |
| `scheduled_for` | Planned day YYYY-MM-DD (create/update). `due_date` is the legacy alias: it sets the same planned day (its date part). |
| `clear` | Unset on update: `scheduled_for` and/or `spec`. |
| `spec_key` | Spec key (e.g. ALY-146): links on create/update, filters the open TODOs on `todo_list`. |
| `bucket` | `todo_list` view: today, upcoming, someday, logbook (exclusive with `status`). |
| `timezone` | IANA name (default UTC) to compute today; the offset is derived as minutes east of UTC. Unknown names are rejected. |
| `cursor` | Next-page cursor from a bucket listing; pass it back unchanged. |
| `before_id`, `after_id` | Neighbour TODO ids for `todo_move`. |
| `item_id`, `text`, `done` | Checklist item id, text (max 200) and done flag. |
| `checklist` | Item texts added on `todo_create` (max 50). |
| `team_id` | Deprecated, ignored. |

**Checklist progress**: `todo_checklist_add`, `todo_checklist_update` and `todo_checklist_remove` make a second read-only request to show the n/m progress.
"""


class ProductivityRequest(ToolRequest):
    model_config = ConfigDict(extra="forbid")

    action: TodoAction = Field(description=ACTION_FIELD_DESCRIPTION)
    id: Optional[UUIDStr] = Field(default=None, description="TODO item ID (UUID).")
    title: Optional[TitleStr] = Field(
        default=None, description="TODO title (required for create)."
    )
    content: Optional[MarkdownStr] = Field(
        default=None,
        description=f"Markdown content (required for create).{MERMAID_HINT}",
    )
    status: Optional[str] = Field(
        default=None,
        description="TODO status. Values: pending (shown as 'backlog' in UI), in_progress, completed, cancelled.",
    )
    priority: Optional[str] = Field(
        default=None, description="TODO priority (low, medium, high, urgent)."
    )
    category: Optional[CategoryStr] = Field(
        default=None, description="Optional category."
    )
    tags: Optional[List[TagStr]] = Field(default=None, description="Tag list.")
    due_date: Optional[DateTimeStr] = Field(
        default=None, description="TODO due date (ISO 8601)."
    )
    limit: int = Field(
        default=20, ge=1, le=100, description="Result limit for list/search."
    )
    offset: int = Field(default=0, ge=0, description="Pagination offset.")
    query: Optional[str] = Field(default=None, description="Search term.")
    days: Optional[int] = Field(
        default=None, ge=1, le=30, description="Day window for upcoming."
    )
    scheduled_for: Optional[DateStr] = Field(
        default=None, description="Planned day (YYYY-MM-DD) for create/update."
    )
    spec_key: Optional[SpecKeyStr] = Field(
        default=None,
        description="Spec key (e.g. ALY-146) to link (create/update) or filter (list).",
    )
    clear: Optional[List[Literal["scheduled_for", "spec"]]] = Field(
        default=None,
        max_length=2,
        description="Fields to unset on update: scheduled_for and/or spec.",
    )
    bucket: Optional[Literal["today", "upcoming", "someday", "logbook"]] = Field(
        default=None, description="Planning view for todo_list."
    )
    timezone: str = Field(
        default="UTC",
        max_length=64,
        description="IANA timezone (e.g. America/Sao_Paulo) used to compute today.",
    )
    cursor: Optional[str] = Field(
        default=None,
        max_length=500,
        description="Next-page cursor returned by a bucket listing (pass unchanged).",
    )
    before_id: Optional[UUIDStr] = Field(
        default=None, description="Place the TODO before this TODO ID."
    )
    after_id: Optional[UUIDStr] = Field(
        default=None, description="Place the TODO after this TODO ID."
    )
    item_id: Optional[UUIDStr] = Field(default=None, description="Checklist item ID.")
    text: Optional[ShortTextStr] = Field(
        default=None, description="Checklist item text (max 200 chars)."
    )
    done: Optional[bool] = Field(default=None, description="Checklist item done flag.")
    checklist: Optional[List[ChecklistTextStr]] = Field(
        default=None,
        max_length=50,
        description="Checklist item texts to add when creating a TODO (max 50).",
    )
    team_id: Optional[UUIDStr] = Field(
        default=None,
        description="Deprecated, ignored: TODOs are personal, never shared.",
    )


_NOT_FOUND_TEXT = "No todo with that id in your list."
_GENERIC_ERROR_TEXT = "The Allye API could not complete the request. Try again later."
_FIELD_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_.]{0,39}$")

# Fixed texts per API code. They never echo the server message, endpoint or ids:
# a foreign todo/neighbour/item must print exactly what an unknown one prints.
_TODO_ERROR_TEXTS: Dict[str, str] = {
    "TODO_NOT_FOUND": _NOT_FOUND_TEXT,
    "CHECKLIST_ITEM_NOT_FOUND": "No checklist item with that id in that todo.",
    "TODO_CLOSED": "Reopen the todo before moving it.",
    "CHECKLIST_LIMIT_REACHED": (
        "The checklist is full (50 items per todo, 20000 per user). "
        "Remove an item first."
    ),
    "TODO_LIMIT_REACHED": (
        "You reached the limit of 10000 todos. Delete completed todos first."
    ),
    "TODO_DATE_IN_PAST": "That date is in the past. Pick today or a later date.",
    "TODO_DATE_CONFLICT": (
        "scheduled_for and due_date name different days. "
        "Send one of them or the same day."
    ),
    "INVALID_CURSOR": (
        "The cursor is not valid: request the first page again without a cursor."
    ),
}


def _todo_error_text(exc: AllyeApiError, payload: "ProductivityRequest") -> str:
    """Actionable text for any todo API error, without server internals."""
    code = exc.code or ""
    status = exc.status_code
    if code == "SPEC_NOT_FOUND_OR_UNREADABLE":
        key = payload.spec_key
        if key:
            return (
                f"No spec '{key}' was found or you cannot read it. "
                "Check the key or drop spec_key."
            )
        return "No spec was found or you cannot read it. Check the spec key."
    if code in _TODO_ERROR_TEXTS:
        return _TODO_ERROR_TEXTS[code]
    if code == "VALIDATION_FAILED":
        if "id must be a uuid" in (exc.api_message or "").lower():
            return "That id is not a valid todo id (UUID)."
        field = exc.details.get("field")
        if isinstance(field, str) and _FIELD_NAME.match(field):
            return f"The API rejected the request: {field}"
        return "The API rejected the request. Check the parameters and try again."
    if status == 429:
        return "Too many requests. Wait a moment and try again later."
    if status == 401:
        return "Not authorised; reconnect the Allye MCP."
    if status == 403:
        if payload.spec_key:
            return "You are not allowed to read that spec."
        return "You are not allowed to do that."
    if status == 404:
        if payload.spec_key and code:
            # Keeps the spec_key behaviour: print the API's own not-found text.
            return explain_projects_error(
                exc, action=payload.action, subject=payload.spec_key
            )
        return _NOT_FOUND_TEXT
    if status is not None and 400 <= status < 500:
        return "The API refused the request."
    return _GENERIC_ERROR_TEXT


class ProductivityTool(Tool):
    name = "productivity"
    description = "Allye Cloud productivity operations (TODOs)."
    request_model = ProductivityRequest
    reject_unknown_fields: ClassVar[bool] = True

    def __init__(self, context: AppContext):
        self._context = context
        self._service = ProductivityService(context.api_client, context.logger)

    async def run(self, payload: ProductivityRequest, context: AppContext):
        # TODOs are per user: no team is resolved or sent, and team_id is ignored.
        try:
            return await self._dispatch(payload)
        except ValueError as exc:
            return error_text(str(exc))
        except AllyeApiError as exc:
            return error_text(_todo_error_text(exc, payload))

    async def _dispatch(self, payload: ProductivityRequest):
        action = payload.action
        if action == "todo_help":
            return await self._handle_help()
        if action == "todo_create":
            return await self._handle_create(payload)
        if action == "todo_list":
            return await self._handle_list(payload)
        if action == "todo_get":
            return await self._handle_get(payload)
        if action == "todo_update":
            return await self._handle_update(payload)
        if action == "todo_delete":
            return await self._handle_delete(payload)
        if action == "todo_stats":
            return await self._handle_stats()
        if action == "todo_search":
            return await self._handle_search(payload)
        if action == "todo_overdue":
            return await self._handle_overdue()
        if action == "todo_upcoming":
            return await self._handle_upcoming(payload)
        if action == "todo_categories":
            return await self._handle_categories()
        if action == "todo_tags":
            return await self._handle_tags()
        if action == "todo_buckets":
            return await self._handle_buckets(payload)
        if action == "todo_move":
            return await self._handle_move(payload)
        if action == "todo_checklist_add":
            return await self._handle_checklist_add(payload)
        if action == "todo_checklist_update":
            return await self._handle_checklist_update(payload)
        if action == "todo_checklist_remove":
            return await self._handle_checklist_remove(payload)

    async def _handle_create(self, payload: ProductivityRequest):
        if not payload.title or not payload.content:
            return text("❌ Provide title and content to create a TODO.")

        if payload.priority and payload.priority not in _ALLOWED_PRIORITIES:
            return text(
                f"❌ Invalid priority: '{payload.priority}'\n\n"
                f"Valid values are: {', '.join(sorted(_ALLOWED_PRIORITIES))}"
            )

        if payload.status and payload.status not in _ALLOWED_STATUSES:
            return text(
                f"❌ Invalid status: '{payload.status}'\n\n"
                f"Valid values are: {', '.join(sorted(_ALLOWED_STATUSES))}"
            )

        todo = await self._service.create_todo(
            title=payload.title,
            content=normalize_markdown_newlines(payload.content),
            status=payload.status or "pending",
            priority=payload.priority or "medium",
            category=payload.category,
            tags=payload.tags or [],
            due_date=payload.due_date,
            scheduled_for=payload.scheduled_for,
            spec_key=payload.spec_key,
            checklist=payload.checklist,
        )
        failure = todo.get("checklist_error") if isinstance(todo, dict) else None
        if failure:
            return text(self._partial_checklist(todo, failure, payload.checklist or []))
        return text(self._format_single(todo, header="✅ TODO created successfully!"))

    @staticmethod
    def _partial_checklist(
        todo: Dict[str, Any], failure: Dict[str, Any], requested: List[str]
    ) -> str:
        index = failure.get("index", 0)
        added = [f"- {item}" for item in requested[:index]]
        remaining = [f"- {item}" for item in requested[index:]]
        return "\n".join(
            [
                "⚠️ TODO created, but some checklist items were not added.",
                "",
                ProductivityService.format_todo(todo),
                "",
                f"Checklist items added ({len(added)}):",
                *(added or ["- none"]),
                f"Checklist items NOT added ({len(remaining)}):",
                *remaining,
                f"Error: {failure.get('message')}",
                "",
                f"todo created: {todo.get('id')}; do not recreate it, "
                "retry only the remaining items",
            ]
        )

    async def _handle_list(self, payload: ProductivityRequest):
        if payload.status and payload.status not in _ALLOWED_STATUSES:
            return text(
                f"❌ Invalid status: '{payload.status}'\n\n"
                f"Valid values are: {', '.join(sorted(_ALLOWED_STATUSES))}"
            )
        if payload.bucket and payload.status:
            raise ValueError("Use bucket or status, not both.")
        if payload.bucket and payload.tags and len(payload.tags) > 1:
            raise ValueError("A bucket listing filters by one tag; pass a single tag.")

        if payload.bucket:
            page = await self._service.list_todo_view(
                payload.bucket,
                timezone=payload.timezone,
                limit=payload.limit,
                cursor=payload.cursor,
                q=payload.query,
                priority=payload.priority,
                tag=(
                    payload.tags[0] if payload.tags and len(payload.tags) == 1 else None
                ),
                category=payload.category,
                spec_key=payload.spec_key,
            )
            return text(
                ProductivityService.format_view_page(
                    page, bucket=payload.bucket, timezone=payload.timezone
                )
            )

        # status or spec_key alone: a single request (the spec filter already
        # returns only open todos); no filter: pending and in_progress merged
        if payload.status or payload.spec_key:
            todos = await self._service.list_todos(
                limit=payload.limit,
                offset=payload.offset,
                status=payload.status,
                priority=payload.priority,
                category=payload.category,
                spec_key=payload.spec_key,
            )
        else:
            # Fetch pending and in_progress separately and merge
            pending = await self._service.list_todos(
                limit=payload.limit,
                offset=payload.offset,
                status="pending",
                priority=payload.priority,
                category=payload.category,
            )
            in_progress = await self._service.list_todos(
                limit=payload.limit,
                offset=payload.offset,
                status="in_progress",
                priority=payload.priority,
                category=payload.category,
            )
            todos = pending + in_progress
        if not todos:
            return text("📋 No TODOs found.")
        body = "\n\n".join(ProductivityService.format_todo(todo) for todo in todos)
        return text(f"📋 **TODOs ({len(todos)}):**\n\n{body}")

    async def _handle_get(self, payload: ProductivityRequest):
        if not payload.id:
            return text("❌ Provide the ID to get a TODO.")
        todo = await self._service.get_todo(payload.id)
        return text(
            self._format_single(todo, header="📋 TODO found", show_content=True)
        )

    async def _handle_update(self, payload: ProductivityRequest):
        if not payload.id:
            return text("❌ Provide the ID to update a TODO.")

        if payload.priority and payload.priority not in _ALLOWED_PRIORITIES:
            return text(
                f"❌ Invalid priority: '{payload.priority}'\n\n"
                f"Valid values are: {', '.join(sorted(_ALLOWED_PRIORITIES))}"
            )

        if payload.status and payload.status not in _ALLOWED_STATUSES:
            return text(
                f"❌ Invalid status: '{payload.status}'\n\n"
                f"Valid values are: {', '.join(sorted(_ALLOWED_STATUSES))}"
            )

        fields = {
            "title": payload.title,
            "content": normalize_markdown_newlines(payload.content),
            "status": payload.status,
            "priority": payload.priority,
            "category": payload.category,
            "tags": payload.tags,
            "due_date": payload.due_date,
            "scheduled_for": payload.scheduled_for,
            "spec_key": payload.spec_key,
        }
        todo = await self._service.update_todo(
            payload.id, clear=payload.clear, **fields
        )
        return text(self._format_single(todo, header="✅ TODO updated"))

    async def _handle_delete(self, payload: ProductivityRequest):
        if not payload.id:
            return text("❌ Provide the ID to delete a TODO.")
        await self._service.delete_todo(payload.id)
        return text(f"🗑️ TODO {payload.id} removed successfully.")

    async def _handle_stats(self):
        stats = await self._service.stats()
        lines = ["📊 **TODO Statistics**"]
        for key, value in (stats or {}).items():
            lines.append(f"- {key}: {value}")
        return text("\n".join(lines))

    async def _handle_search(self, payload: ProductivityRequest):
        if not payload.query:
            return text("❌ Provide a search term (query).")
        todos = await self._service.search(
            payload.query, limit=payload.limit, offset=payload.offset
        )
        if not todos:
            return text("🔍 No TODOs found for the search.")
        body = "\n\n".join(ProductivityService.format_todo(todo) for todo in todos)
        return text(f"🔍 **Search results ({len(todos)}):**\n\n{body}")

    async def _handle_overdue(self):
        todos = await self._service.overdue()
        if not todos:
            return text("✅ No overdue TODOs at the moment.")
        body = "\n\n".join(ProductivityService.format_todo(todo) for todo in todos)
        return text(f"⏰ **Overdue TODOs ({len(todos)}):**\n\n{body}")

    async def _handle_upcoming(self, payload: ProductivityRequest):
        todos = await self._service.upcoming(days=payload.days)
        if not todos:
            return text("📅 No TODOs scheduled for the specified period.")
        body = "\n\n".join(ProductivityService.format_todo(todo) for todo in todos)
        header = f"📅 Scheduled TODOs ({len(todos)}):"
        if payload.days:
            header += f" next {payload.days} days"
        return text(f"{header}\n\n{body}")

    async def _handle_categories(self):
        categories = await self._service.categories()
        if not categories:
            return text("🌿 No categories registered yet.")
        body = "\n".join(f"- {category}" for category in categories)
        return text(f"🌿 **Categories in use:**\n{body}")

    async def _handle_tags(self):
        tags = await self._service.tags()
        if not tags:
            return text("🔖 No tags registered yet.")
        body = "\n".join(f"- {tag}" for tag in tags)
        return text(f"🔖 **Tags in use:**\n{body}")

    async def _handle_buckets(self, payload: ProductivityRequest):
        data = await self._service.todo_buckets(timezone=payload.timezone)
        return text(ProductivityService.format_buckets(data))

    async def _handle_move(self, payload: ProductivityRequest):
        if not payload.id:
            return text("❌ Provide the ID to move a TODO.")
        if not payload.before_id and not payload.after_id:
            raise ValueError("Provide before_id or after_id.")
        result = await self._service.move_todo(
            payload.id, before_id=payload.before_id, after_id=payload.after_id
        )
        todo = result.get("todo") if isinstance(result, dict) else None
        todo = todo if isinstance(todo, dict) else {}
        lines = [
            self._format_single(todo, header="✅ TODO moved"),
            f"Position: {todo.get('position', 'n/a')}",
        ]
        if isinstance(result, dict) and result.get("renumbered"):
            lines.append(
                "The list was renumbered: many positions changed, refetch your views."
            )
        return text("\n".join(lines))

    async def _handle_checklist_add(self, payload: ProductivityRequest):
        if not payload.id or not payload.text:
            return text("❌ Provide the ID and text to add a checklist item.")
        item = await self._service.add_checklist_item(payload.id, text=payload.text)
        return text(
            await self._format_item(payload.id, item, header="✅ Checklist item added")
        )

    async def _handle_checklist_update(self, payload: ProductivityRequest):
        if not payload.id or not payload.item_id:
            return text("❌ Provide the ID and item_id to update a checklist item.")
        if payload.text is None and payload.done is None:
            raise ValueError("Provide text and/or done.")
        item = await self._service.update_checklist_item(
            payload.id, payload.item_id, text=payload.text, done=payload.done
        )
        return text(
            await self._format_item(
                payload.id, item, header="✅ Checklist item updated"
            )
        )

    async def _handle_checklist_remove(self, payload: ProductivityRequest):
        if not payload.id or not payload.item_id:
            return text("❌ Provide the ID and item_id to remove a checklist item.")
        await self._service.remove_checklist_item(payload.id, payload.item_id)
        removed = f"🗑️ Checklist item {payload.item_id} removed from TODO {payload.id}."
        return text(f"{removed}\n{await self._progress(payload.id)}")

    async def _format_item(self, todo_id: str, item: Any, *, header: str) -> str:
        entry = item if isinstance(item, dict) else {}
        mark = "x" if entry.get("done") else " "
        lines = [header, f"- [{mark}] {entry.get('text', '')} (id: {entry.get('id')})"]
        lines.append(await self._progress(todo_id))
        return "\n".join(lines)

    async def _progress(self, todo_id: str) -> str:
        # One read-only GET after the write (never a retry of the write). A
        # failed read must not fail the action nor echo server internals.
        try:
            todo = await self._service.get_todo(todo_id)
        except Exception:
            return "Checklist counts could not be fetched."
        total = todo.get("checklist_total") if isinstance(todo, dict) else None
        done = todo.get("checklist_done") if isinstance(todo, dict) else None
        if isinstance(total, int) and isinstance(done, int):
            return f"Checklist: {done}/{total} done"
        return "Checklist counts could not be fetched."

    async def _handle_help(self):
        return text(
            "📚 **Available actions for productivity**\n\n"
            + _todo_action_formatted_help()
            + _TODO_PARAMETER_HELP
        )

    @staticmethod
    def _format_single(
        todo: Dict[str, Any], *, header: str, show_content: bool = False
    ) -> str:
        return "\n".join(
            [
                header,
                "",
                ProductivityService.format_todo(todo, show_content=show_content),
            ]
        )
