"""Minimal in-memory Projects API implementing the design §7 state machines.

Only what the end-to-end flow test needs (MCP-17). Responses use the
contract shapes of allye-api plan §6 and are wrapped like the real client
returns them; guard failures raise ``AllyeApiError`` with §6.7 codes.
"""

from __future__ import annotations

import re
import uuid
from typing import Any, Dict, List, Optional

from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from tests.projects_fixtures import envelope

USER = {"id": "33333333-3333-3333-3333-333333333333", "name": "Bento"}
_ANCHOR_LINE = re.compile(r"^\s*(?:[-*]\s+|#+\s+)?\[((BR|AC|D|NFR|Q)-\d{2,})\]\s*(.*)$")
_RESOLVED = re.compile(r"^\s*\(\s*resolved\s*\)", re.IGNORECASE)
# Same tables as the allye-api state machines (route-form action names).
_SPEC_ACTIONS = {
    "draft": ["submit", "cancel"],
    "in_review": ["back-to-draft", "approve", "remove-approval", "cancel"],
    "approved": ["remove-approval", "cancel"],
    "in_progress": ["remove-approval", "cancel"],
    "done": ["reopen"],
    "cancelled": ["reopen"],
}
_TASK_ACTIONS = {
    "todo": ["start", "cancel"],
    "in_progress": ["stop", "submit", "cancel"],
    "in_review": ["request-changes", "complete", "cancel"],
    "done": ["reopen"],
    "cancelled": ["reopen"],
}


def _fail(status: int, code: str, message: str, **details: Any) -> AllyeApiError:
    return AllyeApiError(
        f"HTTP {status} calling /api: {message}",
        status_code=status,
        code=code,
        api_message=message,
        details=details or None,
    )


def _id() -> str:
    return str(uuid.uuid4())


class FakeProjectsApi:
    def __init__(self) -> None:
        self.projects: Dict[str, Dict[str, Any]] = {}
        self.apps: Dict[str, List[Dict[str, Any]]] = {}
        self.epics: Dict[str, Dict[str, Any]] = {}
        self.specs: Dict[str, Dict[str, Any]] = {}
        self.tasks: Dict[str, Dict[str, Any]] = {}

    # Helpers -----------------------------------------------------------

    def _next_key(self, project_key: str) -> str:
        project = self.projects[project_key]
        project["next_key_number"] += 1
        return f"{project_key}-{project['next_key_number']}"

    def _app(self, project: str, ref: str) -> Dict[str, Any]:
        for app in self.apps[project]:
            if ref in (app["id"], app["name"]):
                return app
        raise _fail(404, "PROJECT_APP_NOT_FOUND", f"App '{ref}' not found.")

    @staticmethod
    def _anchors(content: str) -> Dict[str, str]:
        anchors: Dict[str, str] = {}
        for line in content.splitlines():
            match = _ANCHOR_LINE.match(line)
            if match:
                anchors[match.group(1)] = match.group(3)
        return anchors

    def _open_items(self, spec: Dict[str, Any]) -> List[Dict[str, Any]]:
        items = []
        for number, line in enumerate(spec["content"].splitlines(), start=1):
            match = _ANCHOR_LINE.match(line)
            resolved = match and _RESOLVED.match(match.group(3))
            if match and match.group(2) == "Q" and not resolved:
                items.append(
                    {"type": "question", "anchor": match.group(1), "line": number}
                )
            if "[NEEDS CLARIFICATION]" in line:
                items.append(
                    {
                        "type": "needs_clarification",
                        "marker": "[NEEDS CLARIFICATION]",
                        "line": number,
                    }
                )
        return items

    def _spec_tasks(self, spec_key: str) -> List[Dict[str, Any]]:
        return [t for t in self.tasks.values() if t["spec_key"] == spec_key]

    def _uncovered(self, spec: Dict[str, Any]) -> List[str]:
        refs = {
            ref
            for task in self._spec_tasks(spec["key"])
            if task["status"] != "cancelled"
            for ref in task["refs"]
        }
        return [
            a
            for a in self._anchors(spec["content"])
            if a.startswith("AC-") and a not in refs
        ]

    def _blocked_by(self, task: Dict[str, Any]) -> List[Dict[str, Any]]:
        return [
            {"key": dep, "status": self.tasks[dep]["status"]}
            for dep in task["depends_on"]
            if self.tasks[dep]["status"] not in ("done", "cancelled")
        ]

    def _task(self, task: Dict[str, Any]) -> Dict[str, Any]:
        spec = self.specs[task["spec_key"]]
        anchors = self._anchors(spec["content"])
        blocked_by = self._blocked_by(task)
        return {
            "id": task["id"],
            "key": task["key"],
            "project_id": spec["project_id"],
            "spec": {
                "id": spec["id"],
                "key": spec["key"],
                "title": spec["title"],
                "status": spec["status"],
            },
            "title": task["title"],
            "status": task["status"],
            "priority": task.get("priority", "medium"),
            "assignee": task.get("assignee"),
            "refs": task["refs"],
            "files": task.get("files", []),
            "verify": task.get("verify"),
            "notes": task.get("notes"),
            "position": task["position"],
            "branch_name": None,
            "pr_url": None,
            "blocked": bool(blocked_by),
            "blocked_by": blocked_by,
            "depends_on": [
                {
                    "id": self.tasks[d]["id"],
                    "key": d,
                    "title": self.tasks[d]["title"],
                    "status": self.tasks[d]["status"],
                }
                for d in task["depends_on"]
            ],
            "blocks": [],
            "refs_detail": [
                {"anchor": r, "text": anchors.get(r, ""), "deprecated": False}
                for r in task["refs"]
            ],
        }

    def _spec(self, spec: Dict[str, Any]) -> Dict[str, Any]:
        tasks = self._spec_tasks(spec["key"])
        epic = self.epics.get(spec["epic_key"]) if spec["epic_key"] else None
        return {
            "id": spec["id"],
            "key": spec["key"],
            "project_id": spec["project_id"],
            "epic": (
                {"id": epic["id"], "key": epic["key"], "title": epic["title"]}
                if epic
                else None
            ),
            "title": spec["title"],
            "type": spec["type"],
            "status": spec["status"],
            "priority": spec["priority"],
            "owner": USER,
            "tags": [],
            "apps": [
                {"id": a["id"], "name": a["name"], "archived": bool(a["archived_at"])}
                for a in self.apps[spec["project_key"]]
                if a["id"] in spec["app_ids"]
            ],
            "current_version": spec["version"],
            "approvals_on_current": len(
                [v for v in spec["approvals"] if v == spec["version"]]
            ),
            "task_stats": {
                "total": len(tasks),
                "done": len([t for t in tasks if t["status"] == "done"]),
                "cancelled": len([t for t in tasks if t["status"] == "cancelled"]),
            },
            "content": spec["content"],
            "open_items": self._open_items(spec),
            "dependencies": {"depends_on": [], "consumers": []},
            "approvals": [],
            "reviewers": [],
            "warnings": {"uncovered_acs": self._uncovered(spec)},
        }

    def _epic(self, epic: Dict[str, Any]) -> Dict[str, Any]:
        specs = [s for s in self.specs.values() if s["epic_key"] == epic["key"]]
        active = [s for s in specs if s["status"] != "cancelled"]
        done = [s for s in active if s["status"] == "done"]
        return {
            "id": epic["id"],
            "project_id": epic["project_id"],
            "key": epic["key"],
            "title": epic["title"],
            "description": epic.get("description"),
            "status": self._epic_status(epic),
            "position": 0,
            "progress": {
                "done": len(done),
                "total": len(active),
                "percent": 100 * len(done) // len(active) if active else 0,
            },
            "cancelled_at": "2026-10-01T00:00:00Z" if epic["cancelled"] else None,
        }

    def _epic_status(self, epic: Dict[str, Any]) -> str:
        if epic["cancelled"]:
            return "cancelled"
        statuses = [
            s["status"] for s in self.specs.values() if s["epic_key"] == epic["key"]
        ]
        if (
            statuses
            and all(s in ("done", "cancelled") for s in statuses)
            and "done" in statuses
        ):
            return "done"
        if any(s in ("in_progress", "done") for s in statuses):
            return "in_progress"
        return "planned"

    def _recalculate(self, spec: Dict[str, Any]) -> Dict[str, Any]:
        """Apply automatic spec/epic transitions; return the cascades."""
        cascades: Dict[str, Any] = {}
        epic = self.epics.get(spec["epic_key"]) if spec["epic_key"] else None
        epic_before = self._epic_status(epic) if epic else None
        before = spec["status"]
        tasks = [t for t in self._spec_tasks(spec["key"]) if t["status"] != "cancelled"]
        if spec["status"] == "approved" and any(t["status"] != "todo" for t in tasks):
            spec["status"] = "in_progress"
        if (
            spec["status"] == "in_progress"
            and tasks
            and all(t["status"] == "done" for t in tasks)
        ):
            spec["status"] = "done"
        if spec["status"] == "done" and any(t["status"] != "done" for t in tasks):
            spec["status"] = "in_progress"
        if spec["status"] != before:
            cascades["spec_transition"] = {
                "key": spec["key"],
                "from": before,
                "to": spec["status"],
            }
        if epic and self._epic_status(epic) != epic_before:
            cascades["epic_transition"] = {
                "key": epic["key"],
                "from": epic_before,
                "to": self._epic_status(epic),
            }
        return cascades

    # Projects / apps ---------------------------------------------------

    def create_project(self, payload: Dict[str, Any], *, team_id: Optional[str] = None):
        key = payload["key"]
        if key in self.projects:
            raise _fail(
                409, "PROJECT_KEY_TAKEN", f"Project key '{key}' is already used."
            )
        project = {
            "id": _id(),
            "key": key,
            "name": payload["name"],
            "status": "active",
            "next_key_number": 0,
        }
        self.projects[key] = project
        self.apps[key] = []
        return envelope({k: v for k, v in project.items() if k != "next_key_number"})

    def create_project_app(
        self, project: str, payload: Dict[str, Any], *, team_id: Optional[str] = None
    ):
        app = {
            "id": _id(),
            "project_id": self.projects[project]["id"],
            "archived_at": None,
            **payload,
        }
        self.apps[project].append(app)
        return envelope(app)

    def list_project_apps(
        self,
        project: str,
        *,
        include_archived: bool = False,
        team_id: Optional[str] = None,
    ):
        apps = [
            a for a in self.apps[project] if include_archived or not a["archived_at"]
        ]
        return envelope(apps)

    def archive_project_app(
        self, project: str, app: str, *, team_id: Optional[str] = None
    ):
        found = self._app(project, app)
        found["archived_at"] = found["archived_at"] or "2026-10-01T00:00:00Z"
        return envelope(found)

    def unarchive_project_app(
        self, project: str, app: str, *, team_id: Optional[str] = None
    ):
        found = self._app(project, app)
        found["archived_at"] = None
        return envelope(found)

    # Epics -------------------------------------------------------------

    def create_epic(self, payload: Dict[str, Any], *, team_id: Optional[str] = None):
        project = payload["project_id"]
        epic = {
            "id": _id(),
            "key": self._next_key(project),
            "project_id": self.projects[project]["id"],
            "title": payload["title"],
            "description": payload.get("description"),
            "cancelled": False,
        }
        self.epics[epic["key"]] = epic
        return envelope(self._epic(epic))

    def get_epic(self, epic: str, *, team_id: Optional[str] = None):
        found = self.epics[epic]
        specs = [self._spec(s) for s in self.specs.values() if s["epic_key"] == epic]
        return envelope({**self._epic(found), "specs": specs})

    def cancel_epic(
        self, epic: str, payload: Any = None, *, team_id: Optional[str] = None
    ):
        found = self.epics[epic]
        if self._epic_status(found) in ("done", "cancelled"):
            raise _fail(
                409,
                "EPIC_INVALID_TRANSITION",
                f"Epic {epic} cannot be cancelled.",
                **{
                    "from": self._epic_status(found),
                    "action": "cancel",
                    "allowed_actions": [],
                },
            )
        found["cancelled"] = True
        open_specs = [
            {"key": s["key"], "title": s["title"], "status": s["status"]}
            for s in self.specs.values()
            if s["epic_key"] == epic and s["status"] not in ("done", "cancelled")
        ]
        return envelope(
            {"epic": self._epic(found), "warnings": {"open_specs": open_specs}}
        )

    def reopen_epic(
        self, epic: str, payload: Any = None, *, team_id: Optional[str] = None
    ):
        found = self.epics[epic]
        if not found["cancelled"]:
            raise _fail(
                409,
                "EPIC_INVALID_TRANSITION",
                f"Epic {epic} is not cancelled.",
                **{
                    "from": self._epic_status(found),
                    "action": "reopen",
                    "allowed_actions": ["cancel"],
                },
            )
        found["cancelled"] = False
        return envelope(self._epic(found))

    # Specs -------------------------------------------------------------

    def _check_apps(self, project: str, app_ids: List[str], current: List[str]) -> None:
        for app_id in app_ids:
            app = self._app(project, app_id)
            if app["archived_at"] and app_id not in current:
                raise _fail(
                    422, "PROJECT_APP_ARCHIVED", f"App '{app['name']}' is archived."
                )

    def _check_epic(self, epic_key: Optional[str]) -> None:
        if epic_key and self.epics[epic_key]["cancelled"]:
            raise _fail(422, "EPIC_CANCELLED", f"Epic {epic_key} is cancelled.")

    def create_spec(self, payload: Dict[str, Any], *, team_id: Optional[str] = None):
        project = payload["project_id"]
        self._check_apps(project, payload.get("app_ids", []), [])
        self._check_epic(payload.get("epic_id"))
        spec = {
            "id": _id(),
            "key": self._next_key(project),
            "project_key": project,
            "project_id": self.projects[project]["id"],
            "epic_key": payload.get("epic_id"),
            "title": payload["title"],
            "type": payload.get("type", "functional"),
            "priority": payload.get("priority", "medium"),
            "status": "draft",
            "content": payload.get("content", ""),
            "version": 1,
            "approvals": [],
            "app_ids": payload.get("app_ids", []),
            "task_seq": 0,
        }
        self.specs[spec["key"]] = spec
        return envelope(self._spec(spec))

    def get_spec(self, spec: str, *, team_id: Optional[str] = None):
        return envelope(self._spec(self.specs[spec]))

    def update_spec(
        self, spec: str, payload: Dict[str, Any], *, team_id: Optional[str] = None
    ):
        found = self.specs[spec]
        if found["status"] in ("done", "cancelled"):
            raise _fail(
                409,
                "SPEC_READ_ONLY",
                f"spec {spec} is {found['status']} and read-only; reopen it first",
                status=found["status"],
                allowed_actions=["reopen"],
            )
        text_change = "content" in payload or "title" in payload
        if (
            text_change
            and found["status"] == "in_progress"
            and not payload.get("change_note")
        ):
            raise _fail(422, "SPEC_CHANGE_NOTE_REQUIRED", "change_note is required.")
        if "epic_id" in payload:
            self._check_epic(payload["epic_id"])
            found["epic_key"] = payload["epic_id"]
        if "app_ids" in payload:
            self._check_apps(found["project_key"], payload["app_ids"], found["app_ids"])
            found["app_ids"] = payload["app_ids"]
        for field in ("title", "content", "priority", "type"):
            if field in payload:
                found[field] = payload[field]
        if text_change:
            found["version"] += 1
            if found["status"] == "approved":
                found["status"] = "in_review"
        return envelope(self._spec(found))

    def transition_spec(
        self,
        spec: str,
        transition: str,
        payload: Any = None,
        *,
        team_id: Optional[str] = None,
    ):
        found = self.specs[spec]
        before = found["status"]
        if transition not in _SPEC_ACTIONS[before]:
            raise _fail(
                409,
                "SPEC_INVALID_TRANSITION",
                f"Cannot {transition} a {before} spec.",
                **{
                    "from": before,
                    "action": transition,
                    "allowed_actions": _SPEC_ACTIONS[before],
                },
            )
        extra: Dict[str, Any] = {}
        if transition == "submit":
            if not found["content"].strip():
                raise _fail(422, "SPEC_EMPTY_CONTENT", f"Spec {spec} has no content.")
            if self._open_items(found):
                raise _fail(
                    422,
                    "SPEC_HAS_OPEN_ITEMS",
                    f"Spec {spec} has open items.",
                    open_items=self._open_items(found),
                )
            found["status"] = "in_review"
        elif transition == "approve":
            found["approvals"].append(found["version"])
            found["status"] = "approved"
            extra["approval"] = {
                "user": USER,
                "version": found["version"],
                "is_current_version": True,
                "source": "mcp",
                "self_approval": True,
            }
        elif transition == "back-to-draft":
            found["status"] = "draft"
        elif transition == "cancel":
            found["status"] = "cancelled"
        elif transition == "reopen":
            found["status"] = "draft" if before == "cancelled" else "in_progress"
        detail = self._spec(found)
        return envelope(
            {
                "spec": detail,
                "transition": {
                    "action": transition,
                    "from": before,
                    "to": found["status"],
                },
                "previous_status": before,
                "warnings": detail["warnings"],
                **extra,
            }
        )

    # Tasks -------------------------------------------------------------

    def bulk_create_tasks(
        self, spec: str, tasks: List[Dict[str, Any]], *, team_id: Optional[str] = None
    ):
        found = self.specs[spec]
        if found["status"] in ("done", "cancelled"):
            raise _fail(
                409,
                "SPEC_NOT_ACCEPTING_TASKS",
                f"spec {spec} is {found['status']}; reopen it to add tasks",
                status=found["status"],
                allowed_actions=["reopen"],
            )
        anchors = self._anchors(found["content"])
        unknown = [
            r for item in tasks for r in item.get("refs", []) if r not in anchors
        ]
        if unknown:
            raise _fail(
                422,
                "TASK_INVALID_REFS",
                "Unknown anchors.",
                unknown=unknown,
                deprecated=[],
                valid=sorted(anchors),
            )
        temp_map: Dict[str, str] = {}
        created = []
        for item in tasks:
            found["task_seq"] += 1
            key = f"{spec}.{found['task_seq']}"
            temp_map[item["temp_id"]] = key
            self.tasks[key] = {
                "id": _id(),
                "key": key,
                "spec_key": spec,
                "title": item["title"],
                "status": "todo",
                "refs": item.get("refs", []),
                "verify": item.get("verify"),
                "files": item.get("files", []),
                "position": found["task_seq"],
                "depends_on": [
                    temp_map[d] for d in item.get("depends_on_temp_ids", [])
                ],
            }
            created.append(self._task(self.tasks[key]))
        detail = self._spec(found)
        return envelope(
            {
                "created": created,
                "existing": [],
                # Like the API: temp_id → task id (UUID).
                "temp_id_map": {t: self.tasks[k]["id"] for t, k in temp_map.items()},
                "coverage": {},
                "warnings": detail["warnings"],
            }
        )

    def next_task(self, *, team_id: Optional[str] = None, **filters: Any):
        ready = [
            t
            for t in sorted(self.tasks.values(), key=lambda t: t["position"])
            if t["status"] == "todo"
            and not self._blocked_by(t)
            and self.specs[t["spec_key"]]["status"] in ("approved", "in_progress")
            and (not filters.get("spec_id") or t["spec_key"] == filters["spec_id"])
        ]
        if not ready:
            return envelope({"task": None, "reason": "no_ready_tasks"})
        return envelope({"task": self._task(ready[0])})

    def transition_task(
        self,
        task: str,
        transition: str,
        payload: Any = None,
        *,
        team_id: Optional[str] = None,
    ):
        found = self.tasks[task]
        spec = self.specs[found["spec_key"]]
        before = found["status"]
        if transition not in _TASK_ACTIONS[before]:
            raise _fail(
                409,
                "TASK_INVALID_TRANSITION",
                f"Cannot {transition} a task in {before}.",
                **{
                    "from": before,
                    "action": transition,
                    "allowed_actions": _TASK_ACTIONS[before],
                },
            )
        if transition == "start":
            if spec["status"] not in ("approved", "in_progress"):
                raise _fail(
                    422,
                    "TASK_SPEC_NOT_STARTABLE",
                    f"Spec {spec['key']} is {spec['status']}.",
                    spec_key=spec["key"],
                    spec_status=spec["status"],
                )
            blocked_by = self._blocked_by(found)
            if blocked_by:
                raise _fail(
                    422,
                    "TASK_BLOCKED",
                    f"Task {task} is blocked.",
                    blocked_by=blocked_by,
                )
            found["assignee"] = found.get("assignee") or USER
        target = {
            "start": "in_progress",
            "stop": "todo",
            "submit": "in_review",
            "request-changes": "in_progress",
            "complete": "done",
            "cancel": "cancelled",
            "reopen": "todo" if before == "cancelled" else "in_progress",
        }[transition]
        found["status"] = target
        cascades = self._recalculate(spec)
        extra: Dict[str, Any] = {}
        if transition in ("complete", "cancel"):
            extra["unblocked"] = self._ready_dependents(found)
        return envelope(
            {
                "task": self._task(found),
                "transition": {"action": transition, "from": before, "to": target},
                "warnings": {"uncovered_acs": self._uncovered(spec)},
                **cascades,
                **extra,
            }
        )

    def _ready_dependents(self, task: Dict[str, Any]) -> List[Dict[str, Any]]:
        """``TaskTransitionResult.unblocked``: todo dependents now ready."""
        return [
            {"id": other["id"], "key": other["key"], "title": other["title"]}
            for other in self.tasks.values()
            if task["key"] in other["depends_on"]
            and other["status"] == "todo"
            and not self._blocked_by(other)
            and self.specs[other["spec_key"]]["status"] in ("approved", "in_progress")
        ]
