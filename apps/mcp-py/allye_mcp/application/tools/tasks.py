# SPDX-License-Identifier: Elastic-2.0
"""``tasks`` tool: thin, executable units of a spec."""

from __future__ import annotations

from typing import Annotated, Any, Dict, List, Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field, model_validator

from allye_mcp.application.formatters.tasks import (
    format_bulk_result,
    format_task_detail,
    format_task_line,
    format_task_start_context,
    format_task_transition,
    group_by_status,
)
from allye_mcp.application.presenters import text, with_team_line
from allye_mcp.application.tool_base import UUIDStr, normalize_markdown_newlines
from allye_mcp.application.tools._projects_base import (
    PERMISSIONS_NOTE,
    ProjectsActionTool,
    resolve_me,
    team_of,
)
from allye_mcp.application.tools._projects_types import (
    AnchorRef,
    EpicRef,
    PagedRequest,
    Priority,
    ProjectRef,
    ProjectsRequestBase,
    SpecRef,
    TaskRef,
    TaskStatus,
    TransitionNoteRequest,
    UserRef,
    check_clear,
    require_any_field,
)
from allye_mcp.domain.tasks import BULK_MAX_ITEMS, TaskService, validate_bulk
from allye_mcp.infrastructure.context import AppContext

FileList = Optional[List[str]]
ClearableField = Literal["assignee_id", "verify", "notes", "branch_name", "pr_url"]
PrUrl = Annotated[
    str, Field(max_length=2000, pattern=r"^https?://\S+$", description="PR URL.")
]


def _files_field() -> Any:
    return Field(
        default=None,
        max_length=100,
        description='Paths to create/change; "app:path" when the project has several apps.',
    )


def _check_files(files: FileList) -> None:
    for path in files or []:
        if not path or len(path) > 500:
            raise ValueError("each file path must have 1-500 characters")


class _TaskFields(ProjectsRequestBase):
    refs: Optional[List[AnchorRef]] = Field(
        default=None, description='Spec anchors, e.g. ["AC-03","BR-02"].'
    )
    files: FileList = _files_field()
    verify: Optional[str] = Field(
        default=None, max_length=2000, description="Command that proves the task."
    )
    notes: Optional[str] = Field(default=None, max_length=2000)
    priority: Optional[Priority] = None
    assignee_id: Optional[UserRef] = None
    position: Optional[int] = Field(default=None, ge=0)

    @model_validator(mode="after")
    def _files(self) -> "_TaskFields":
        _check_files(self.files)
        return self


class TaskListRequest(PagedRequest):
    action: Literal["task_list"]
    project: Optional[ProjectRef] = None
    spec: Optional[SpecRef] = None
    epic: Optional[EpicRef] = None
    status: Optional[TaskStatus] = Field(
        default=None, description="Explicit status wins over include_* flags."
    )
    include_done: bool = True
    include_cancelled: bool = False
    assignee_id: Optional[Union[Literal["me"], UUIDStr]] = Field(
        default=None, description="User UUID or 'me'."
    )
    blocked: Optional[bool] = None

    @model_validator(mode="after")
    def _scope(self) -> "TaskListRequest":
        require_any_field(self, ("project", "spec", "epic"), "task_list")
        return self


class TaskMineRequest(ProjectsRequestBase):
    action: Literal["task_mine"]
    project: Optional[ProjectRef] = None
    include_done: bool = True
    include_cancelled: bool = False
    limit: int = Field(default=20, ge=1, le=100)


class TaskGetRequest(ProjectsRequestBase):
    action: Literal["task_get"]
    task: TaskRef


class TaskCreateRequest(_TaskFields):
    action: Literal["task_create"]
    spec: SpecRef
    title: str = Field(min_length=1, max_length=300, description="Imperative.")
    depends_on: Optional[List[TaskRef]] = None


class TaskUpdateRequest(_TaskFields):
    action: Literal["task_update"]
    task: TaskRef
    title: Optional[str] = Field(default=None, min_length=1, max_length=300)
    branch_name: Optional[str] = Field(default=None, min_length=1, max_length=255)
    pr_url: Optional[PrUrl] = None
    clear: Optional[List[ClearableField]] = Field(
        default=None, description="Fields to unset (sent as null)."
    )
    add_depends_on: Optional[List[TaskRef]] = None
    remove_depends_on: Optional[List[TaskRef]] = None

    @model_validator(mode="after")
    def _one_field(self) -> "TaskUpdateRequest":
        require_any_field(self, (*_UPDATE_FIELDS, *_DEP_FIELDS, "clear"), "task_update")
        check_clear(self)
        return self


class BulkTaskInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    temp_id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")
    title: str = Field(min_length=1, max_length=300)
    refs: Optional[List[AnchorRef]] = None
    files: FileList = _files_field()
    verify: Optional[str] = Field(default=None, max_length=2000)
    notes: Optional[str] = Field(default=None, max_length=2000)
    priority: Optional[Priority] = None
    assignee_id: Optional[UserRef] = None
    position: Optional[int] = Field(default=None, ge=0)
    depends_on_temp_ids: Optional[List[str]] = None
    depends_on_task_ids: Optional[List[TaskRef]] = Field(
        default=None, description="Existing tasks (keys/UUIDs) this one waits for."
    )

    @model_validator(mode="after")
    def _files(self) -> "BulkTaskInput":
        _check_files(self.files)
        return self


class TaskBulkCreateRequest(ProjectsRequestBase):
    action: Literal["task_bulk_create"]
    spec: SpecRef
    tasks: List[BulkTaskInput] = Field(
        min_length=1,
        json_schema_extra={"maxItems": BULK_MAX_ITEMS},
        description="1-50 tasks; temp_id unique; depends_on_temp_ids within the batch.",
    )

    @model_validator(mode="after")
    def _batch(self) -> "TaskBulkCreateRequest":
        problems = validate_bulk(self.tasks)
        if problems:
            raise ValueError("; ".join(problems))
        return self


class TaskStartRequest(TransitionNoteRequest):
    action: Literal["task_start"]
    task: TaskRef


class TaskStopRequest(TransitionNoteRequest):
    action: Literal["task_stop"]
    task: TaskRef


class TaskSubmitRequest(TransitionNoteRequest):
    action: Literal["task_submit"]
    task: TaskRef
    pr_url: Optional[PrUrl] = None
    branch_name: Optional[str] = Field(default=None, min_length=1, max_length=255)


class TaskRequestChangesRequest(TransitionNoteRequest):
    action: Literal["task_request_changes"]
    task: TaskRef


class TaskCompleteRequest(TransitionNoteRequest):
    action: Literal["task_complete"]
    task: TaskRef


class TaskCancelRequest(TransitionNoteRequest):
    action: Literal["task_cancel"]
    task: TaskRef


class TaskReopenRequest(TransitionNoteRequest):
    action: Literal["task_reopen"]
    task: TaskRef


class TaskNextRequest(ProjectsRequestBase):
    action: Literal["task_next"]
    project: Optional[ProjectRef] = None
    spec: Optional[SpecRef] = None
    assignee: Union[Literal["me", "any"], UUIDStr] = Field(
        default="me",
        description="'me' or a user UUID (both include unassigned tasks), or 'any'.",
    )


_UPDATE_FIELDS = (
    "title",
    "refs",
    "files",
    "verify",
    "notes",
    "priority",
    "assignee_id",
    "position",
    "branch_name",
    "pr_url",
)
_DEP_FIELDS = ("add_depends_on", "remove_depends_on")
_CREATE_FIELDS = (
    "title",
    "refs",
    "files",
    "verify",
    "notes",
    "priority",
    "assignee_id",
    "position",
)


def _hidden_note(include_done: bool, include_cancelled: bool) -> str:
    hidden = []
    if not include_done:
        hidden.append("done hidden (include_done=true)")
    if not include_cancelled:
        hidden.append("cancelled hidden (include_cancelled=true)")
    return f" ({'; '.join(hidden)})" if hidden else ""


def _unblocked_lines(result: Dict[str, Any], *, fallback: str) -> List[str]:
    """``Unblocked: KEY title`` per task the transition made ready
    (``TaskTransitionResult.unblocked`` on complete/cancel), then ``Next:``.

    ``fallback`` is the ``Next:`` line when no task became ready."""
    unblocked = [
        ref
        for ref in result.get("unblocked") or []
        if isinstance(ref, dict) and ref.get("key")
    ]
    lines = [
        f"Unblocked: {ref['key']} {ref.get('title') or ''}".rstrip()
        for ref in unblocked
    ]
    if not unblocked:
        return [fallback]
    keys = [str(ref["key"]) for ref in unblocked]
    others = f" (or {', '.join(keys[1:])})" if len(keys) > 1 else ""
    lines.append(f"Next: tasks.task_start task={keys[0]}{others}")
    return lines


TASKS_DESCRIPTION = f"""Tasks: thin, executable units of a spec. A task never restates business rules: it
points to spec anchors (refs: ["AC-03","BR-02"]), lists files to create/change
("app:path" when the project has several apps), a verify command that proves it, and
short implementation notes.

Lifecycle (fixed): todo → in_progress → in_review → done (+ cancelled). Every task goes
through in_review before done (no shortcut). task_reopen: done → in_progress,
cancelled → todo. Nothing can be deleted; use task_cancel. No free status changes.
task_start requires the spec to be approved/in_progress and every dependency done or
cancelled. "Blocked" is calculated from dependencies, it is not a status.
Done/cancelled tasks are read-only except branch_name and pr_url. task_update clear=[...]
unsets assignee_id/verify/notes/branch_name/pr_url. Tasks can be added only while the
spec is draft/in_review/approved/in_progress (reopen a done spec first).
A task has at most one assignee (the agent acts on behalf of the user); task_start
assigns the caller only when the task has no assignee.
Uncovered spec ACs never block task_start; the response shows a warning.
task_complete/task_cancel list the tasks they unblock.
task_list and task_mine show done tasks and hide cancelled ones by default
(include_done=true, include_cancelled=false; an explicit status wins on task_list).
assignee_id accepts a user UUID or 'me' (you) everywhere.
Every transition takes an optional note as `reason` or `comment` (aliases; stored in
the task activity), e.g. task_request_changes comment="..." or reason="...".
Run the task's verify command before task_submit.

Typical flow: task_next → specs.spec_context → task_start → implement → run verify
→ task_submit → task_complete (or task_request_changes).
Create many tasks at once with task_bulk_create (temp_id + depends_on_temp_ids;
idempotent by title: re-sending a batch returns existing tasks unchanged).
Use `task` with the key (ALY-7.3) or UUID; `spec` with ALY-7.

{PERMISSIONS_NOTE} Any member with projects:update can start, submit, complete or
cancel any task, whoever the assignee is.
"""


class TasksTool(ProjectsActionTool):
    name = "tasks"
    description = TASKS_DESCRIPTION
    request_models = {
        "task_list": TaskListRequest,
        "task_mine": TaskMineRequest,
        "task_get": TaskGetRequest,
        "task_create": TaskCreateRequest,
        "task_update": TaskUpdateRequest,
        "task_bulk_create": TaskBulkCreateRequest,
        "task_start": TaskStartRequest,
        "task_stop": TaskStopRequest,
        "task_submit": TaskSubmitRequest,
        "task_request_changes": TaskRequestChangesRequest,
        "task_complete": TaskCompleteRequest,
        "task_cancel": TaskCancelRequest,
        "task_reopen": TaskReopenRequest,
        "task_next": TaskNextRequest,
    }

    def __init__(self, context: AppContext):
        self._service = TaskService(context.api_client, context.logger)

    async def _transition_result(
        self, req: Any, ctx: AppContext, name: str
    ) -> Dict[str, Any]:
        note = getattr(req, "note", None)
        # Task transitions take the note as ``comment`` (TaskTransitionDto).
        payload = {"comment": note} if note else None
        return await self._service.transition(
            req.task, name, payload, team_id=team_of(req, ctx)
        )

    async def _transition(self, req: Any, ctx: AppContext, name: str) -> List[str]:
        return format_task_transition(await self._transition_result(req, ctx, name))

    # Reads -------------------------------------------------------------

    async def _handle_task_list(self, req: TaskListRequest, ctx: AppContext):
        page = await self._service.list(
            team_id=team_of(req, ctx),
            project_id=req.project,
            spec_id=req.spec,
            epic_id=req.epic,
            status=req.status,
            include_done=req.include_done,
            include_cancelled=req.include_cancelled,
            assignee_id=req.assignee_id,
            blocked=req.blocked,
            limit=req.limit,
            offset=req.offset,
        )
        scope = req.spec or req.epic or req.project
        if not page.items:
            hidden = (
                ""
                if req.status
                else _hidden_note(req.include_done, req.include_cancelled)
            )
            return text(f"No tasks found in {scope}{hidden}.")
        lines = [f"Tasks of {scope} ({len(page.items)} of {page.total})"]
        # Without a project filter, label each item with its team ([AC-12]).
        show_team = req.project is None
        lines += [format_task_line(t, show_team=show_team) for t in page.items]
        return text("\n".join(lines))

    async def _handle_task_mine(self, req: TaskMineRequest, ctx: AppContext):
        page = await self._service.mine(
            project=req.project,
            include_done=req.include_done,
            include_cancelled=req.include_cancelled,
            limit=req.limit,
            team_id=team_of(req, ctx),
        )
        if not page.items:
            hidden = _hidden_note(req.include_done, req.include_cancelled)
            return text(f"No tasks assigned to you{hidden}. Next: tasks.task_next")
        return text(
            f"My tasks ({len(page.items)} of {page.total})\n"
            + group_by_status(page.items, show_team=req.project is None)
        )

    async def _handle_task_get(self, req: TaskGetRequest, ctx: AppContext):
        task = await self._service.get(req.task, team_id=team_of(req, ctx))
        return text(format_task_detail(task))

    async def _handle_task_next(self, req: TaskNextRequest, ctx: AppContext):
        result = await self._service.next(
            project=req.project,
            spec=req.spec,
            assignee=None if req.assignee == "any" else req.assignee,
            team_id=team_of(req, ctx),
        )
        task = result.get("task")
        if not task:
            reason = result.get("reason") or "no_ready_tasks"
            return text(
                f"No ready task ({reason}): every todo task is blocked, taken by "
                "someone else, or its spec is not approved/in_progress. See task_list."
            )
        spec = task.get("spec") if isinstance(task.get("spec"), dict) else {}
        spec_key = spec.get("key") or str(task.get("key", "")).rsplit(".", 1)[0]
        return text(
            format_task_detail(task, compact=True)
            + f"\nNext: specs.spec_context spec={spec_key} then "
            f"tasks.task_start task={task.get('key')}"
        )

    # Writes ------------------------------------------------------------

    async def _handle_task_create(self, req: TaskCreateRequest, ctx: AppContext):
        payload: Dict[str, Any] = {"spec_id": req.spec}
        payload.update(req.model_dump(include=set(_CREATE_FIELDS), exclude_none=True))
        if "assignee_id" in payload:
            payload["assignee_id"] = await resolve_me(payload["assignee_id"], ctx)
        if "notes" in payload:
            payload["notes"] = normalize_markdown_newlines(payload["notes"])
        if req.depends_on:
            payload["depends_on_task_ids"] = req.depends_on
        task = await self._service.create(payload, team_id=team_of(req, ctx))
        key = task.get("key", "?")
        lines = [f"Task created: {format_task_line(task)}"]
        if not req.refs:
            lines.append("Warning: task has no refs; coverage will flag it.")
        lines.append(
            f"Next: tasks.task_start task={key} (spec must be approved), or more "
            "tasks with task_create/task_bulk_create."
        )
        return text(with_team_line("\n".join(lines), task.get("team")))

    async def _handle_task_update(self, req: TaskUpdateRequest, ctx: AppContext):
        team_id = team_of(req, ctx)
        fields = req.model_dump(include=set(_UPDATE_FIELDS), exclude_none=True)
        if "notes" in fields:
            fields["notes"] = normalize_markdown_newlines(fields["notes"])
        if "assignee_id" in fields:
            fields["assignee_id"] = await resolve_me(fields["assignee_id"], ctx)
        for name in req.clear or []:
            fields[name] = None  # PATCH null clears the field
        task: Optional[Dict[str, Any]] = None
        if fields:
            task = await self._service.update(req.task, fields, team_id=team_id)
        deps = await self._service.apply_dependency_changes(
            req.task,
            add=req.add_depends_on or [],
            remove=req.remove_depends_on or [],
            team_id=team_id,
        )
        key = (task or {}).get("key", req.task)
        lines = [f"Task {key} updated"]
        if task:
            lines.append(format_task_line(task))
        if deps is not None:
            depends_on = ", ".join(
                f"{ref.get('key')} ({ref.get('status')})"
                for ref in deps.get("depends_on") or []
            )
            lines.append(f"depends on: {depends_on or 'none'}")
        # Only the PATCH carries the team; dependency-only updates show none
        # and fetch none ([D-19]).
        return text(with_team_line("\n".join(lines), (task or {}).get("team")))

    async def _handle_task_bulk_create(
        self, req: TaskBulkCreateRequest, ctx: AppContext
    ):
        items = [item.model_dump(exclude_none=True) for item in req.tasks]
        for item in items:
            if "notes" in item:
                item["notes"] = normalize_markdown_newlines(item["notes"])
            if "assignee_id" in item:
                item["assignee_id"] = await resolve_me(item["assignee_id"], ctx)
        result = await self._service.bulk_create(
            req.spec, items, team_id=team_of(req, ctx)
        )
        return text(format_bulk_result(req.spec, result, items))

    # Transitions -------------------------------------------------------

    async def _handle_task_start(self, req: TaskStartRequest, ctx: AppContext):
        result = await self._transition_result(req, ctx, "start")
        task = result.get("task") or {}
        assignee = task.get("assignee")
        suffix = None
        if isinstance(assignee, dict) and assignee.get("name"):
            suffix = f"(assignee: {assignee['name']})"
        lines = format_task_transition(result, suffix=suffix)
        context = format_task_start_context(task)
        if context:
            lines += ["", context]
        lines.append("Next: implement, run verify, then tasks.task_submit")
        return text("\n".join(lines))

    async def _handle_task_stop(self, req: TaskStopRequest, ctx: AppContext):
        lines = await self._transition(req, ctx, "stop")
        lines.append("Next: tasks.task_next for another task, or task_start later.")
        return text("\n".join(lines))

    async def _handle_task_submit(self, req: TaskSubmitRequest, ctx: AppContext):
        fields = req.model_dump(include={"pr_url", "branch_name"}, exclude_none=True)
        if fields:
            await self._service.update(req.task, fields, team_id=team_of(req, ctx))
        result = await self._transition_result(req, ctx, "submit")
        lines = format_task_transition(result)
        task = result.get("task") or {}
        if not (req.pr_url or task.get("pr_url")):
            verify = task.get("verify")
            reminder = f" (`{verify}`)" if verify else ""
            lines.append(
                f"Reminder: no PR recorded; make sure verify passed{reminder}."
            )
        lines.append(
            f"Next: tasks.task_complete task={task.get('key', req.task)} after review "
            "(or task_request_changes)."
        )
        return text("\n".join(lines))

    async def _handle_task_request_changes(
        self, req: TaskRequestChangesRequest, ctx: AppContext
    ):
        result = await self._transition_result(req, ctx, "request-changes")
        lines = format_task_transition(result)
        key = (result.get("task") or {}).get("key", req.task)
        lines.append(
            "Next: address the requested changes, run verify, then "
            f"tasks.task_submit task={key}"
        )
        return text("\n".join(lines))

    async def _handle_task_complete(self, req: TaskCompleteRequest, ctx: AppContext):
        result = await self._transition_result(req, ctx, "complete")
        lines = format_task_transition(result)
        lines += _unblocked_lines(result, fallback="Next: tasks.task_next")
        return text("\n".join(lines))

    async def _handle_task_cancel(self, req: TaskCancelRequest, ctx: AppContext):
        result = await self._transition_result(req, ctx, "cancel")
        lines = format_task_transition(result)
        lines += _unblocked_lines(
            result,
            fallback="Next: tasks.task_next (task_reopen brings it back to todo).",
        )
        return text("\n".join(lines))

    async def _handle_task_reopen(self, req: TaskReopenRequest, ctx: AppContext):
        result = await self._transition_result(req, ctx, "reopen")
        lines = format_task_transition(result)
        task = result.get("task") or {}
        key = task.get("key", req.task)
        to = (result.get("transition") or {}).get("to") or task.get("status")
        if to == "todo":
            lines.append(f"Next: tasks.task_start task={key}")
        else:
            lines.append(
                f"Next: implement the fix, run verify, then tasks.task_submit task={key}"
            )
        return text("\n".join(lines))


__all__ = ["BulkTaskInput", "TASKS_DESCRIPTION", "TasksTool"]
