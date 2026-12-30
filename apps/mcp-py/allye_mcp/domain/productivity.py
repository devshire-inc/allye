# SPDX-License-Identifier: Elastic-2.0
"""Domain helpers for productivity (TODO) operations."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone as dt_timezone
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple
from zoneinfo import ZoneInfo

from allye_mcp.infrastructure.allye_api.client import AllyeApiClient, AllyeApiError


def _ensure_iso_datetime(value: str) -> str:
    """Convert common datetime formats to ISO 8601."""

    value = value.strip()
    if not value:
        raise ValueError("Data vazia.")
    try:
        if len(value) == 10:
            dt = datetime.strptime(value, "%Y-%m-%d")
            return dt.isoformat()
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return dt.isoformat()
    except ValueError as exc:  # pragma: no cover
        raise ValueError(
            "Invalid date format. Use YYYY-MM-DD or a full ISO date (e.g. 2024-12-31T23:59:59Z)."
        ) from exc


VIEW_BUCKETS = ("today", "upcoming", "someday", "logbook")
_CLEARABLE = {
    "scheduled_for": "scheduledFor",
    "spec": "specKey",
    "spec_key": "specKey",
}
# clear name -> the field whose value it contradicts
_CLEAR_FIELD = {"spec": "spec_key"}


def _check_spec_key(value: Any) -> None:
    if value is not None and not isinstance(value, str):
        raise ValueError("spec_key must be a string.")


def today_in(
    timezone: Optional[str] = "UTC", *, now: Optional[datetime] = None
) -> Tuple[str, int]:
    """Return ``(today, utc_offset)`` for an IANA timezone.

    ``today`` is the local date (``YYYY-MM-DD``) at ``now`` (default: the real
    clock; a naive ``now`` is read as UTC). ``utc_offset`` is the integer of
    minutes EAST of UTC at local noon of that date, so a DST change during the
    day is resolved the way the API expects. ``None``/``"UTC"`` use
    ``datetime.timezone.utc`` and never need tzdata. Anything that is not a
    known IANA name is an input error: there is no silent UTC fallback.
    """

    if timezone is None or timezone == "UTC":
        zone: Any = dt_timezone.utc
    else:
        zone = _load_zone(timezone)
    instant = now if now is not None else datetime.now(dt_timezone.utc)
    if instant.tzinfo is None:
        instant = instant.replace(tzinfo=dt_timezone.utc)
    local = instant.astimezone(zone)
    noon = datetime(local.year, local.month, local.day, 12, tzinfo=zone)
    offset = noon.utcoffset() or timedelta(0)
    return local.strftime("%Y-%m-%d"), int(offset.total_seconds() // 60)


def _load_zone(name: Any) -> ZoneInfo:
    error = ValueError(
        f"Unknown timezone '{name}'. Use an IANA name like America/Sao_Paulo."
    )
    if not isinstance(name, str) or not name.strip() or name != name.strip():
        raise error
    if "\\" in name or name.startswith("/") or ".." in name:
        raise error
    try:
        return ZoneInfo(name)
    except Exception as exc:  # unknown key, directory, bad data, bad chars
        raise error from exc


def _date_part(value: str, name: str) -> str:
    """``YYYY-MM-DD`` of a date or ISO datetime string (the date as written)."""
    text = value.strip() if isinstance(value, str) else ""
    try:
        datetime.strptime(text[:10], "%Y-%m-%d")
    except ValueError:
        raise ValueError(f"{name} must be YYYY-MM-DD.") from None
    return text[:10]


def _scheduled_for(value: Any) -> str:
    if not isinstance(value, str) or len(value.strip()) != 10:
        raise ValueError("scheduled_for must be YYYY-MM-DD.")
    return _date_part(value, "scheduled_for")


def _check_date_conflict(due_date: Any, scheduled_for: Any) -> None:
    """Reject, before any request, a due_date on another day than scheduled_for.

    Same-day comparison: only the date part of ``due_date`` as written is used.
    """
    if not due_date or not scheduled_for:
        return
    if _date_part(due_date, "due_date") != _scheduled_for(scheduled_for):
        raise ValueError(
            "due_date and scheduled_for must be the same day; "
            "use scheduled_for alone to plan the todo."
        )


def _clean_checklist(checklist: Any) -> List[str]:
    if checklist is None:
        return []
    if isinstance(checklist, (str, bytes)) or not isinstance(checklist, Iterable):
        raise ValueError("checklist must be a list of non-empty strings.")
    items = list(checklist)
    for item in items:
        if not isinstance(item, str) or not item.strip():
            raise ValueError("checklist must be a list of non-empty strings.")
    return items


class ProductivityService:
    """Async facade around the Allye API for TODO management."""

    def __init__(
        self,
        api_client: AllyeApiClient,
        logger,
        clock: Optional[Callable[[], datetime]] = None,
    ):
        self._api = api_client
        self._logger = logger
        self._clock = clock

    def _today(self, timezone: Optional[str]) -> Tuple[str, int]:
        return today_in(timezone, now=self._clock() if self._clock else None)

    async def create_todo(
        self,
        *,
        title: str,
        content: str,
        status: str,
        priority: str,
        category: Optional[str],
        tags: Iterable[str],
        due_date: Optional[str] = None,
        scheduled_for: Optional[str] = None,
        spec_key: Optional[str] = None,
        checklist: Optional[Iterable[str]] = None,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        _check_date_conflict(due_date, scheduled_for)
        _check_spec_key(spec_key)
        items = _clean_checklist(checklist)
        payload = {
            "title": title,
            "content": content,
            "status": status,
            "priority": priority,
            "category": category,
            "tags": list(tags),
        }
        if due_date:
            payload["dueDate"] = _ensure_iso_datetime(due_date)
        if scheduled_for:
            payload["scheduledFor"] = _scheduled_for(scheduled_for)
        if spec_key:
            payload["specKey"] = spec_key
        created = await self._call(
            self._api.create_todo_item, _strip_none(payload), team_id=team_id
        )
        if not items:
            return created
        # Items are added one by one after the todo exists. On the first
        # failure we stop and report what was added instead of raising, so the
        # caller can show the created todo and the items already in place.
        result = dict(created) if isinstance(created, dict) else {}
        added: List[Any] = []
        if not result.get("id"):
            result["checklist"] = added
            result["checklist_error"] = {
                "index": 0,
                "message": "the API response had no todo id to attach items to.",
            }
            return result
        for index, text in enumerate(items):
            try:
                added.append(
                    await self._call(
                        self._api.add_todo_checklist_item, result.get("id"), text=text
                    )
                )
            except Exception as exc:  # never lose the created id or added items
                result["checklist_error"] = {"index": index, "message": str(exc)}
                break
        result["checklist"] = added
        return result

    async def list_todos(
        self,
        *,
        limit: int,
        offset: int,
        status: Optional[str] = None,
        priority: Optional[str] = None,
        category: Optional[str] = None,
        spec_key: Optional[str] = None,
        team_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        params = {
            "limit": limit,
            "offset": offset,
            "status": status,
            "priority": priority,
            "category": category,
            "spec": spec_key,
        }
        result = await self._call(
            self._api.list_todo_items, **_strip_none(params), team_id=team_id
        )
        return self._coerce_list(result, keys=("todo_items", "items", "todos"))

    async def get_todo(
        self, todo_id: str, *, team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        return await self._call(self._api.get_todo_item, todo_id, team_id=team_id)

    async def update_todo(
        self,
        todo_id: str,
        *,
        team_id: Optional[str] = None,
        clear: Optional[Iterable[str]] = None,
        **fields,
    ) -> Dict[str, Any]:
        _check_date_conflict(fields.get("due_date"), fields.get("scheduled_for"))
        _check_spec_key(fields.get("spec_key"))
        clears = list(clear or [])
        for name in clears:
            if not isinstance(name, str) or name not in _CLEARABLE:
                raise ValueError(
                    "clear accepts only: " + ", ".join(sorted(_CLEARABLE)) + "."
                )
            if fields.get(_CLEAR_FIELD.get(name, name)):
                raise ValueError(f"{name} cannot be set and cleared in one call.")
            if name == "scheduled_for" and fields.get("due_date"):
                raise ValueError(
                    "scheduled_for cannot be cleared while setting due_date; "
                    "due_date plans the todo on its day."
                )
        if "due_date" in fields and fields["due_date"]:
            fields["dueDate"] = _ensure_iso_datetime(fields.pop("due_date"))
        if fields.get("scheduled_for"):
            fields["scheduledFor"] = _scheduled_for(fields.pop("scheduled_for"))
        if fields.get("spec_key"):
            fields["specKey"] = fields.pop("spec_key")
        for key in ("due_date", "scheduled_for", "spec_key"):
            if not fields.get(key):
                fields.pop(key, None)
        payload = _strip_none(fields)
        for name in clears:
            payload[_CLEARABLE[name]] = None
        if not payload:
            raise ValueError("No field was given to update.")
        return await self._call(
            self._api.update_todo_item, todo_id, payload, team_id=team_id
        )

    async def delete_todo(self, todo_id: str, *, team_id: Optional[str] = None) -> None:
        await self._call(self._api.delete_todo_item, todo_id, team_id=team_id)

    async def stats(self, *, team_id: Optional[str] = None) -> Dict[str, Any]:
        return await self._call(self._api.get_todo_stats, team_id=team_id) or {}

    async def search(
        self, query: str, *, limit: int, offset: int, team_id: Optional[str] = None
    ) -> List[Dict[str, Any]]:
        # The API has no pagination on the search endpoint; the signature stays
        # for a later support.
        result = await self._call(
            self._api.search_todo_items, query=query, team_id=team_id
        )
        return self._coerce_list(result, keys=("todo_items", "items", "todos"))

    async def overdue(self, *, team_id: Optional[str] = None) -> List[Dict[str, Any]]:
        result = await self._call(self._api.list_todo_overdue, team_id=team_id)
        return self._coerce_list(result, keys=("todo_items", "items", "todos"))

    async def upcoming(
        self, *, days: Optional[int] = None, team_id: Optional[str] = None
    ) -> List[Dict[str, Any]]:
        result = await self._call(
            self._api.list_todo_upcoming, days=days, team_id=team_id
        )
        return self._coerce_list(result, keys=("todo_items", "items", "todos"))

    async def categories(self, *, team_id: Optional[str] = None) -> List[str]:
        payload = await self._call(self._api.get_todo_categories, team_id=team_id)
        return _coerce_str_list(payload, fallback_key="categories")

    async def tags(self, *, team_id: Optional[str] = None) -> List[str]:
        payload = await self._call(self._api.get_todo_tags, team_id=team_id)
        return _coerce_str_list(payload, fallback_key="tags")

    async def todo_buckets(
        self, *, timezone: Optional[str] = "UTC", team_id: Optional[str] = None
    ) -> Dict[str, Any]:
        today, utc_offset = self._today(timezone)
        result = await self._call(
            self._api.get_todo_buckets, today=today, utc_offset=utc_offset
        )
        return result if isinstance(result, dict) else {}

    async def list_todo_view(
        self,
        bucket: str,
        *,
        timezone: Optional[str] = "UTC",
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
        sort: Optional[str] = None,
        q: Optional[str] = None,
        priority: Optional[str] = None,
        tag: Optional[str] = None,
        category: Optional[str] = None,
        spec_key: Optional[str] = None,
        team_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        if bucket not in VIEW_BUCKETS:
            raise ValueError("bucket must be one of: " + ", ".join(VIEW_BUCKETS) + ".")
        today, _ = self._today(timezone)
        params = {
            "limit": limit,
            "cursor": cursor,
            "sort": sort,
            "q": q,
            "priority": priority,
            "tag": tag,
            "category": category,
            "spec": spec_key,
        }
        result = await self._call(
            self._api.list_todo_view, bucket, today=today, **_strip_none(params)
        )
        next_cursor = result.get("next_cursor") if isinstance(result, dict) else None
        return {
            "items": self._coerce_list(result, keys=("items",)),
            "next_cursor": next_cursor if isinstance(next_cursor, str) else None,
        }

    async def move_todo(
        self,
        todo_id: str,
        *,
        before_id: Optional[str] = None,
        after_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await self._call(
            self._api.move_todo_item, todo_id, before_id=before_id, after_id=after_id
        )

    async def add_checklist_item(self, todo_id: str, *, text: str) -> Dict[str, Any]:
        return await self._call(self._api.add_todo_checklist_item, todo_id, text=text)

    async def update_checklist_item(
        self,
        todo_id: str,
        item_id: str,
        *,
        text: Optional[str] = None,
        done: Optional[bool] = None,
    ) -> Dict[str, Any]:
        return await self._call(
            self._api.update_todo_checklist_item,
            todo_id,
            item_id,
            text=text,
            done=done,
        )

    async def remove_checklist_item(self, todo_id: str, item_id: str) -> None:
        await self._call(self._api.remove_todo_checklist_item, todo_id, item_id)

    async def _call(self, func, *args, **kwargs):
        try:
            from allye_mcp.domain._service_base import run_in_context

            return await run_in_context(func, *args, **kwargs)
        except AllyeApiError:
            raise
        except Exception as exc:  # pragma: no cover
            if self._logger:
                self._logger.error("Allye API request failed: %s", exc)
            raise

    @staticmethod
    def _coerce_list(value: Any, *, keys: Iterable[str]) -> List[Dict[str, Any]]:
        if isinstance(value, list):
            return value
        if isinstance(value, dict):
            for key in keys:
                data = value.get(key)
                if isinstance(data, list):
                    return data
            data = value.get("data")
            if isinstance(data, list):
                return data
            # alguns endpoints retornam dict com 'data' contendo outro dict
            if isinstance(data, dict):
                for key in keys:
                    nested = data.get(key)
                    if isinstance(nested, list):
                        return nested
        return []

    @staticmethod
    def format_todo(item: Dict[str, Any], *, show_content: bool = False) -> str:
        lines = [
            f"📋 **{item.get('title', 'No title')}**",
            f"ID: {item.get('id', 'N/A')}",
            f"Status: {item.get('status', 'unknown')}",
            f"Priority: {item.get('priority', 'unknown')}",
            f"Category: {item.get('category') or 'not set'}",
            f"Due date: {format_date(item.get('dueDate') or item.get('due_date'))}",
            f"Created at: {format_date(item.get('createdAt') or item.get('created_at'))}",
        ]
        scheduled = item.get("scheduled_for") or item.get("scheduledFor")
        if scheduled:
            lines.append(f"Scheduled for: {format_date(scheduled)}")
        if item.get("status") == "completed":
            lines.append(
                f"Completed at: {format_date(item.get('completedAt') or item.get('completed_at'))}"
            )
        closed = item.get("closed_at") or item.get("closedAt")
        if closed:
            lines.append(f"Closed at: {format_date(closed)}")
        checklist = item.get("checklist")
        entries = checklist if isinstance(checklist, list) else []
        total = item.get("checklist_total")
        done = item.get("checklist_done")
        if not isinstance(total, int) or isinstance(total, bool):
            total, done = len(entries), sum(1 for e in entries if e.get("done"))
        elif not isinstance(done, int):
            done = 0
        if total:
            lines.append(f"Checklist: {done}/{total} done")
        for entry in entries:
            mark = "x" if entry.get("done") else " "
            lines.append(f"- [{mark}] {entry.get('text', '')} (id: {entry.get('id')})")
        spec = item.get("spec")
        if isinstance(spec, dict):
            key = spec.get("key") if spec.get("state") == "ok" else None
            lines.append(f"Spec: {key}" if key else "Spec: spec unavailable")
        if show_content and item.get("content"):
            lines.append("")
            lines.append("**Content:**")
            lines.append(item.get("content"))
        return "\n".join(lines)

    @staticmethod
    def format_buckets(data: Dict[str, Any]) -> str:
        raw_today = data.get("today")
        today: Dict[str, Any] = raw_today if isinstance(raw_today, dict) else {}
        closed = today.get("closed_today")
        lines = [
            "📅 **Todo views**",
            f"Today: {today.get('total', 0)} (now {today.get('now', 0)}, "
            f"overdue {today.get('overdue', 0)}, later {today.get('later', 0)}, "
            f"closed today {closed if closed is not None else 'n/a'})",
            f"Upcoming: {data.get('upcoming', 0)}",
            f"Someday: {data.get('someday', 0)}",
            f"Logbook: {data.get('logbook', 0)}",
        ]
        return "\n".join(lines)

    @staticmethod
    def format_view_page(
        page: Dict[str, Any],
        *,
        bucket: str,
        sort: Optional[str] = None,
        timezone: Optional[str] = None,
    ) -> str:
        items = page.get("items") or []
        if items:
            body = "\n\n".join(ProductivityService.format_todo(i) for i in items)
        else:
            body = f"No todos in {bucket}."
        cursor = page.get("next_cursor")
        if not cursor:
            return body
        args = [f"bucket={bucket}", f"cursor={cursor}"]
        if sort:
            args.append(f"sort={sort}")
        if timezone:
            args.append(f"timezone={timezone}")
        return (
            f"{body}\n\nMore todos available. Call todo_list again with "
            f"{' '.join(args)} (same bucket, sort, timezone and filters; "
            "pass the cursor unchanged)."
        )


def _strip_none(data: Dict[str, Any]) -> Dict[str, Any]:
    return {key: value for key, value in data.items() if value not in (None, "")}


def _coerce_str_list(value: Any, *, fallback_key: str) -> List[str]:
    if isinstance(value, list):
        return [str(item) for item in value]
    if isinstance(value, dict):
        data = value.get(fallback_key) or value.get("data")
        if isinstance(data, list):
            return [str(item) for item in data]
    return []


def format_date(value: Optional[str]) -> str:
    if not value:
        return "not set"
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return dt.strftime("%Y-%m-%d")
    except ValueError:
        return value
