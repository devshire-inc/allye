# SPDX-License-Identifier: Elastic-2.0
"""``specs`` tool: the single source of truth for a piece of work."""

from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Mapping, Optional

from allye_mcp.application.formatters.specs import (
    format_anchors,
    format_coverage,
    format_diff,
    format_open_items,
    format_spec_context,
    format_spec_detail,
    format_spec_line,
    format_spec_refs,
    format_spec_version,
    format_stale_line,
    format_validation_report,
    format_versions,
    format_warnings,
    idle_days,
    resolved_questions,
)
from allye_mcp.application.formatters.projects import project_ref, source_label
from allye_mcp.application.presenters import text, with_team_line
from allye_mcp.application.tool_base import normalize_markdown_newlines
from allye_mcp.application.tools._projects_base import (
    PERMISSIONS_NOTE,
    ProjectsActionTool,
    team_of,
)
from allye_mcp.application.tools._projects_errors import RESOLVE_QUESTIONS_HINT
from allye_mcp.application.tools.specs_models import (
    SPEC_REQUEST_MODELS,
    SpecAnchorsRequest,
    SpecApproveRequest,
    SpecBackToDraftRequest,
    SpecCancelRequest,
    SpecContextRequest,
    SpecCoverageRequest,
    SpecCreateRequest,
    SpecDependencyAddRequest,
    SpecDependencyRemoveRequest,
    SpecDiffRequest,
    SpecGetRequest,
    SpecListRequest,
    SpecRemoveApprovalRequest,
    SpecReopenRequest,
    SpecStaleRequest,
    SpecSubmitRequest,
    SpecUpdateRequest,
    SpecValidateRequest,
    SpecVersionsRequest,
)
from allye_mcp.domain.projects import ProjectService
from allye_mcp.domain.specs import SpecService, default_diff_range
from allye_mcp.infrastructure.allye_api.client import AllyeApiError
from allye_mcp.infrastructure.context import AppContext

_RESOLVED_MARK = re.compile(r"\(\s*resolved\s*\)", re.IGNORECASE)

SPECS_DESCRIPTION = f"""Specs: the single source of truth for a piece of work (rules, acceptance criteria,
design, code references). Tasks only POINT to spec anchors; never copy rules into tasks.

Anchors: a list item or heading starting with [KIND-NN] — [BR-01] business rule,
[AC-01] acceptance criterion (EARS: WHEN … THE SYSTEM SHALL …), [D-01] decision,
[NFR-01] non-functional, [Q-01] open question. Never renumber anchors; to drop one,
remove it from the text (it becomes deprecated). Open [Q-xx] items and
[NEEDS CLARIFICATION] markers block spec_submit. Mark an answered question as
`[Q-NN] (resolved) <question> → <answer>` (kept, no longer blocks) or remove it.

Lifecycle (fixed): draft → in_review → approved → in_progress → done (+ cancelled).
- spec_submit / spec_back_to_draft: move draft ⇄ in_review.
- spec_approve (in_review only): ONLY when the user explicitly asks you to approve this
  spec in this conversation. Never approve on your own initiative or as a step of a larger flow.
  Self-approval by the author is allowed and is recorded as coming from MCP.
- spec_remove_approval removes only YOUR OWN approval (an approved spec left with no
  approval goes back to in_review).
- approved → in_progress → done happen automatically from task progress.
- One approval on the current version is enough (fixed).
- Editing an approved spec invalidates approvals (back to in_review); editing an
  in_progress spec requires change_note (it becomes a highlighted amendment, no
  re-approval); done/cancelled specs are read-only (dependencies can still change).
- spec_update epic=<KEY> moves a spec into (or between) epics; detach_epic=true makes it loose.
- AC coverage never blocks anything: responses carry a "Warning: uncovered ACs" line.
- spec_reopen: done → in_progress, cancelled → draft (old approvals never count again).
  Nothing can be deleted; use spec_cancel (its tasks are not cancelled).
- spec_back_to_draft / spec_approve / spec_cancel / spec_reopen take an optional note as
  `reason` or `comment` (aliases, recorded in the activity).
- No free status changes: only the transition actions above.

Before implementing anything, call spec_context: one call returns the spec, anchors,
tasks, apps, dependencies, epic and AC coverage. Use `spec` with the key (ALY-7) or UUID.
spec_validate checks a draft (and proposed tasks) without writing; a read (projects:select)
to run before spec_create and task_bulk_create.

{PERMISSIONS_NOTE}
"""


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _transition_spec(result: Mapping[str, Any]) -> Mapping[str, Any]:
    spec = result.get("spec")
    return spec if isinstance(spec, Mapping) else result


def _status_after(result: Mapping[str, Any]) -> Optional[str]:
    transition = result.get("transition") or {}
    status = transition.get("to") or _transition_spec(result).get("status")
    return str(status) if status else None


def _note_payload(req: Any, field: str = "reason") -> Dict[str, Any]:
    """Body for spec transitions: the API names the note ``reason`` (back-to-draft,
    cancel, reopen) or ``comment`` (approve)."""
    note = getattr(req, "note", None)
    return {field: note} if note else {}


def _transition_line(
    ref: str, result: Mapping[str, Any], extra: Optional[str] = None
) -> str:
    """``ALY-7: in_review → approved`` from a ``SpecTransitionResult``.

    ``previous_status`` equals ``transition.from``; when the action keeps the
    status (``to == from``) the line says so.
    """
    spec = _transition_spec(result)
    transition = result.get("transition") or {}
    to = transition.get("to") or spec.get("status")
    before = result.get("previous_status") or transition.get("from")
    key = spec.get("key", ref)
    if before and before == to:
        line = f"{key}: status unchanged ({to})"
    elif before:
        line = f"{key}: {before} → {to}"
    else:
        line = f"{key} → {to}"
    if extra:
        line += f" {extra}"
    return line


def _with_warning(lines: List[str], warnings: Any, status: Optional[str] = None) -> str:
    warning = format_warnings(warnings, status=status)
    if warning:
        lines.append(warning)
    return "\n".join(lines)


class SpecsTool(ProjectsActionTool):
    name = "specs"
    description = SPECS_DESCRIPTION
    request_models = dict(SPEC_REQUEST_MODELS)

    def __init__(self, context: AppContext, *, now: Callable[[], datetime] = _now):
        self._service = SpecService(context.api_client, context.logger)
        self._projects = ProjectService(context.api_client, context.logger)
        self._now = now

    # Helpers -----------------------------------------------------------

    async def _app_ids(
        self, spec_or_project: str, apps: List[str], team_id: Optional[str]
    ) -> List[str]:
        return await self._projects.app_ids(spec_or_project, apps, team_id=team_id)

    async def _project_of_spec(self, spec: str, team_id: Optional[str]) -> str:
        """The spec's project, from the API payload (never the key prefix:
        migrated specs keep legacy keys, e.g. ``OLD-12`` inside ``APP``)."""
        detail = await self._service.get(spec, team_id=team_id)
        return project_ref(detail) or str(detail.get("project_id"))

    def _transition_text(
        self,
        req: Any,
        result: Mapping[str, Any],
        extra: Optional[str] = None,
        next_hint: Optional[str] = None,
    ) -> str:
        lines = [_transition_line(req.spec, result, extra)]
        text_ = _with_warning(lines, result.get("warnings"), _status_after(result))
        text_ = with_team_line(text_, _transition_spec(result).get("team"))
        return f"{text_}\n{next_hint}" if next_hint else text_

    # Reads -------------------------------------------------------------

    async def _handle_spec_list(self, req: SpecListRequest, ctx: AppContext):
        team_id = team_of(req, ctx)
        app_id = None
        if req.app and req.project:
            app_id = (await self._app_ids(req.project, [req.app], team_id))[0]
        page = await self._service.list(
            team_id=team_id,
            project_id=req.project,
            epic_id=req.epic,
            status=req.status,
            include_done=req.include_done,
            include_cancelled=req.include_cancelled,
            type=req.type,
            owner_id=req.owner_id,
            app_id=app_id,
            q=req.query,
            limit=req.limit,
            offset=req.offset,
        )
        if not page.items:
            hidden = []
            if not req.status and not req.include_cancelled:
                hidden.append("cancelled hidden (include_cancelled=true)")
            if not req.status and not req.include_done:
                hidden.append("done hidden")
            suffix = f" ({'; '.join(hidden)})" if hidden else ""
            scope = req.project or "your teams"
            return text(f"No specs found in {scope}{suffix}.")
        title = f"Specs of {req.project}" if req.project else "Specs"
        lines = [f"{title} ({len(page.items)} of {page.total})"]
        # Without a project the items span teams: label each one ([AC-12]).
        show_team = req.project is None
        lines += [format_spec_line(s, show_team=show_team) for s in page.items]
        return text("\n".join(lines))

    async def _handle_spec_get(self, req: SpecGetRequest, ctx: AppContext):
        team_id = team_of(req, ctx)
        if req.version:
            version = await self._service.get_version(
                req.spec, req.version, team_id=team_id
            )
            return text(
                format_spec_version(
                    req.spec, version, include_content=req.include_content
                )
            )
        spec = await self._service.get(req.spec, team_id=team_id)
        resolved = await self._resolved_questions(req.spec, spec, team_id)
        return text(
            format_spec_detail(
                spec, include_content=req.include_content, resolved=resolved
            )
        )

    async def _resolved_questions(
        self, ref: str, spec: Mapping[str, Any], team_id: Optional[str]
    ) -> Optional[List[str]]:
        """Keys of the resolved questions (``Anchor.resolved``). ``SpecDetail``
        has only the open items, so the anchors are read only when the content
        mentions ``(resolved)``; a failure there never fails spec_get."""
        if not _RESOLVED_MARK.search(str(spec.get("content") or "")):
            return None
        try:
            anchors = await self._service.anchors(ref, team_id=team_id)
        except AllyeApiError:
            return None
        return resolved_questions(anchors)

    async def _handle_spec_context(self, req: SpecContextRequest, ctx: AppContext):
        context = await self._service.context(req.spec, team_id=team_of(req, ctx))
        return text(
            format_spec_context(
                context,
                include_content=req.include_content,
                include_done_tasks=req.include_done_tasks,
            )
        )

    async def _handle_spec_versions(self, req: SpecVersionsRequest, ctx: AppContext):
        versions = await self._service.versions(
            req.spec, limit=req.limit, team_id=team_of(req, ctx)
        )
        return text(format_versions(req.spec, versions))

    async def _handle_spec_diff(self, req: SpecDiffRequest, ctx: AppContext):
        team_id = team_of(req, ctx)
        from_version, to_version = req.from_version, req.to_version
        if to_version and not from_version:
            from_version = to_version - 1
        if not to_version:
            spec = await self._service.get(req.spec, team_id=team_id)
            current = spec.get("current_version")
            if from_version:
                to_version = current
            else:
                diff_range = default_diff_range(current)
                if diff_range is None:
                    return text(
                        f"{req.spec} has only v{current or 1}; nothing to diff."
                    )
                from_version, to_version = diff_range
        if not from_version or not to_version or from_version == to_version:
            return text(
                f"Nothing to diff: from_version and to_version must differ "
                f"(got v{from_version} → v{to_version})."
            )
        diff = await self._service.diff(
            req.spec, from_version, to_version, team_id=team_id
        )
        return text(format_diff(req.spec, diff, max_lines=req.max_lines))

    async def _handle_spec_anchors(self, req: SpecAnchorsRequest, ctx: AppContext):
        anchors = await self._service.anchors(
            req.spec,
            include_deprecated=req.include_deprecated,
            team_id=team_of(req, ctx),
        )
        return text(format_anchors(req.spec, anchors, kind=req.kind))

    async def _handle_spec_coverage(self, req: SpecCoverageRequest, ctx: AppContext):
        coverage = await self._service.coverage(req.spec, team_id=team_of(req, ctx))
        return text(format_coverage(req.spec, coverage))

    async def _handle_spec_stale(self, req: SpecStaleRequest, ctx: AppContext):
        page = await self._service.stale(
            req.project, days=req.days, limit=req.limit, team_id=team_of(req, ctx)
        )
        scope = req.project or "any project"
        if not page.items:
            return text(f"No stale specs in {scope} (idle ≥ {req.days}d in progress).")
        now = self._now()
        items = sorted(
            page.items,
            key=lambda s: -(
                idle_days(s.get("last_activity_at") or s.get("updated_at"), now) or 0
            ),
        )
        lines = [f"Stale specs in {scope} (idle ≥ {req.days}d): {page.total}"]
        show_team = req.project is None
        lines += [format_stale_line(s, now, show_team=show_team) for s in items]
        lines.append("Next: specs.spec_context spec=<KEY> to catch up.")
        return text("\n".join(lines))

    # Writes ------------------------------------------------------------

    async def _handle_spec_create(self, req: SpecCreateRequest, ctx: AppContext):
        team_id = team_of(req, ctx)
        payload: Dict[str, Any] = {
            "project_id": req.project,
            "title": req.title,
            "type": req.type,
            "content": normalize_markdown_newlines(req.content) or "",
        }
        if req.epic:
            payload["epic_id"] = req.epic
        if req.priority:
            payload["priority"] = req.priority
        if req.tags is not None:
            payload["tags"] = req.tags
        if req.apps:
            payload["app_ids"] = await self._app_ids(req.project, req.apps, team_id)
        spec = await self._service.create(payload, team_id=team_id)
        key = spec.get("key", "?")
        lines = [
            f"Spec created: {key} [{spec.get('status', 'draft')}] "
            f"v{spec.get('current_version', 1)} {spec.get('title', req.title)}"
        ]
        if spec.get("open_items"):
            lines.append(f"open: {format_open_items(spec.get('open_items'))}")
        warning = format_warnings(spec.get("warnings"))
        if warning:
            lines.append(warning)
        lines.append(
            f"Next: specs.spec_update spec={key} content=... to write it, then "
            f"specs.spec_submit spec={key}"
        )
        return text(with_team_line("\n".join(lines), spec.get("team")))

    async def _handle_spec_validate(self, req: SpecValidateRequest, ctx: AppContext):
        team_id = team_of(req, ctx)
        payload: Dict[str, Any] = {
            "project_id": req.project,
            "content": normalize_markdown_newlines(req.content) or "",
        }
        if req.title:
            payload["title"] = req.title
        if req.type:
            payload["type"] = req.type
        if req.epic:
            payload["epic_id"] = req.epic
        if req.apps:
            payload["app_ids"] = await self._app_ids(req.project, req.apps, team_id)
        if req.tasks:
            tasks: List[Dict[str, Any]] = []
            for task in req.tasks:
                item: Dict[str, Any] = {"title": task.title, "refs": list(task.refs)}
                if task.temp_id:
                    item = {"temp_id": task.temp_id, **item}
                tasks.append(item)
            payload["tasks"] = tasks
        report = await self._service.validate(payload, team_id=team_id)
        return text(format_validation_report(report))

    async def _handle_spec_update(self, req: SpecUpdateRequest, ctx: AppContext):
        team_id = team_of(req, ctx)
        payload: Dict[str, Any] = req.model_dump(
            include={
                "title",
                "change_note",
                "priority",
                "type",
                "tags",
                "base_version",
            },
            exclude_none=True,
        )
        if req.content is not None:
            payload["content"] = normalize_markdown_newlines(req.content)
        if req.epic:
            payload["epic_id"] = req.epic
        elif req.detach_epic:
            payload["epic_id"] = None
        if req.apps is not None:
            project = await self._project_of_spec(req.spec, team_id)
            payload["app_ids"] = await self._app_ids(project, req.apps, team_id)
        spec = await self._service.update(req.spec, payload, team_id=team_id)
        key = spec.get("key", req.spec)
        status = spec.get("status")
        lines = [f"Spec {key} saved as v{spec.get('current_version')} [{status}]"]
        changed_text = req.title is not None or req.content is not None
        if changed_text and status == "in_review":
            lines.append(
                "Approvals of earlier versions no longer apply; spec is in_review "
                "(ask the user to approve)."
            )
        if changed_text and status == "in_progress":
            lines.append("Amendment recorded (highlighted); no re-approval needed.")
        if req.epic:
            lines.append(f"Moved to {req.epic}; both epics recalculated.")
        elif req.detach_epic:
            lines.append("Detached from its epic (loose spec); epic recalculated.")
        open_items = spec.get("open_items")
        if open_items:
            lines.append(f"open: {format_open_items(open_items)}")
        body = _with_warning(lines, spec.get("warnings"), status)
        if status == "draft":
            if open_items:
                body += (
                    f"\nNext: {RESOLVE_QUESTIONS_HINT} (and replace any "
                    "[NEEDS CLARIFICATION]) with spec_update, then "
                    f"specs.spec_submit spec={key}"
                )
            else:
                body += f"\nNext: specs.spec_submit spec={key} when it is ready."
        # The team of the PATCH response ([BR-10]), never the read before it.
        return text(with_team_line(body, spec.get("team")))

    # Transitions -------------------------------------------------------

    async def _handle_spec_submit(self, req: SpecSubmitRequest, ctx: AppContext):
        result = await self._service.transition(
            req.spec, "submit", team_id=team_of(req, ctx)
        )
        spec = _transition_spec(result)
        version = spec.get("current_version")
        return text(
            self._transition_text(
                req,
                result,
                f"(v{version}). Approval needed: ask the user to approve; do not "
                "approve yourself unless asked.",
            )
        )

    async def _handle_spec_back_to_draft(
        self, req: SpecBackToDraftRequest, ctx: AppContext
    ):
        result = await self._service.transition(
            req.spec, "back-to-draft", _note_payload(req), team_id=team_of(req, ctx)
        )
        key = _transition_spec(result).get("key", req.spec)
        return text(
            self._transition_text(
                req,
                result,
                next_hint=f"Next: edit with spec_update, then specs.spec_submit "
                f"spec={key}",
            )
        )

    async def _handle_spec_approve(self, req: SpecApproveRequest, ctx: AppContext):
        payload: Dict[str, Any] = _note_payload(req, "comment")
        if req.version is not None:
            payload["version"] = req.version
        result = await self._service.transition(
            req.spec, "approve", payload, team_id=team_of(req, ctx)
        )
        spec = _transition_spec(result)
        approval = result.get("approval") or {}
        tags = []
        if approval.get("self_approval"):
            tags.append("self-approval")
        tags.append(f"source: {source_label(approval.get('source')) or 'mcp'}")
        version = approval.get("version") or spec.get("current_version")
        lines = [
            f"Approval recorded on {spec.get('key', req.spec)} v{version} "
            f"({', '.join(tags)}).",
            _transition_line(req.spec, result),
        ]
        body = _with_warning(lines, result.get("warnings"), _status_after(result))
        return text(with_team_line(body, spec.get("team")))

    async def _handle_spec_remove_approval(
        self, req: SpecRemoveApprovalRequest, ctx: AppContext
    ):
        result = await self._service.transition(
            req.spec, "remove-approval", team_id=team_of(req, ctx)
        )
        body = _with_warning(
            ["Your approval was removed.", _transition_line(req.spec, result)],
            result.get("warnings"),
            _status_after(result),
        )
        return text(with_team_line(body, _transition_spec(result).get("team")))

    async def _handle_spec_cancel(self, req: SpecCancelRequest, ctx: AppContext):
        result = await self._service.transition(
            req.spec, "cancel", _note_payload(req), team_id=team_of(req, ctx)
        )
        key = _transition_spec(result).get("key", req.spec)
        return text(
            self._transition_text(
                req,
                result,
                next_hint=(
                    "Its tasks are not cancelled automatically.\n"
                    f"Next: tasks.task_list spec={key} to cancel open tasks if "
                    f"needed (tasks.task_cancel); specs.spec_reopen spec={key} "
                    "undoes it (back to draft)."
                ),
            )
        )

    async def _handle_spec_reopen(self, req: SpecReopenRequest, ctx: AppContext):
        result = await self._service.transition(
            req.spec, "reopen", _note_payload(req), team_id=team_of(req, ctx)
        )
        key = _transition_spec(result).get("key", req.spec)
        extra = None
        if _status_after(result) == "draft":
            extra = "(back to the start: edit, then spec_submit and approval again)"
            next_hint = (
                f"Next: specs.spec_update spec={key} if needed, then "
                f"specs.spec_submit spec={key}"
            )
        else:
            next_hint = (
                f"Next: add tasks (tasks.task_create spec={key}) or reopen tasks "
                f"(tasks.task_reopen), then tasks.task_next"
            )
        return text(self._transition_text(req, result, extra, next_hint))

    # Dependencies ------------------------------------------------------

    async def _handle_spec_dependency_add(
        self, req: SpecDependencyAddRequest, ctx: AppContext
    ):
        deps = await self._service.add_dependency(
            req.spec, req.depends_on, team_id=team_of(req, ctx)
        )
        target = next(
            (
                ref
                for ref in deps.get("depends_on") or []
                if req.depends_on in (ref.get("key"), ref.get("id"))
            ),
            None,
        )
        rendered = format_spec_refs([target]) if target else req.depends_on
        return text(f"{req.spec} now depends on {rendered}")

    async def _handle_spec_dependency_remove(
        self, req: SpecDependencyRemoveRequest, ctx: AppContext
    ):
        deps = await self._service.remove_dependency(
            req.spec, req.depends_on, team_id=team_of(req, ctx)
        )
        remaining = format_spec_refs(deps.get("depends_on"))
        return text(
            f"Dependency removed: {req.spec} no longer depends on {req.depends_on}\n"
            f"depends on: {remaining}"
        )


__all__ = ["SPECS_DESCRIPTION", "SpecsTool"]
