# SPDX-License-Identifier: Elastic-2.0
"""Plain-text formatters for tasks, task transitions and bulk results."""

from __future__ import annotations

from typing import Any, Dict, List, Mapping, Optional, Sequence

from allye_mcp.application.formatters.projects import field_lines, join, name_of
from allye_mcp.application.formatters.specs import coverage_counts, format_warnings
from allye_mcp.application.presenters import team_line, with_team_prefix

_STATUS_ORDER = ("in_progress", "in_review", "todo", "done", "cancelled")


def _items(value: Any) -> List[Mapping[str, Any]]:
    return [item for item in value or [] if isinstance(item, Mapping)]


def _refs_status(refs: Any) -> str:
    return ", ".join(
        (
            f"{ref.get('key')} ({ref.get('status')})"
            if ref.get("status")
            else str(ref.get("key"))
        )
        for ref in _items(refs)
    )


def _spec_key(task: Mapping[str, Any]) -> Optional[str]:
    spec = task.get("spec")
    if isinstance(spec, Mapping):
        return spec.get("key")
    key = str(task.get("key") or "")
    return key.rsplit(".", 1)[0] if "." in key else None


def _spec_status(result: Mapping[str, Any]) -> Optional[str]:
    """Spec status after a task transition (the cascade wins over the snapshot)."""
    cascade = result.get("spec_transition")
    if isinstance(cascade, Mapping) and cascade.get("to"):
        return str(cascade["to"])
    task = result.get("task") or {}
    spec = task.get("spec") if isinstance(task, Mapping) else None
    if isinstance(spec, Mapping) and spec.get("status"):
        return str(spec["status"])
    return None


def _bulk_spec_status(tasks: Sequence[Mapping[str, Any]]) -> Optional[str]:
    for task in tasks:
        spec = task.get("spec")
        if isinstance(spec, Mapping) and spec.get("status"):
            return str(spec["status"])
    return None


def _bulk_next(spec_ref: str, status: Optional[str]) -> str:
    if status == "draft":
        return f"specs.spec_submit spec={spec_ref} when the spec is ready"
    if status == "in_review":
        return f"ask the user to approve {spec_ref} (tasks start after approval)"
    if status in ("approved", "in_progress"):
        return "tasks.task_next to pick the first ready task"
    return f"specs.spec_context spec={spec_ref}"


def format_task_line(task: Mapping[str, Any], *, show_team: bool = False) -> str:
    first = f"{task.get('key', '?')} [{task.get('status')}]"
    if task.get("blocked"):
        blockers = ", ".join(str(b.get("key")) for b in _items(task.get("blocked_by")))
        first += f" blocked by {blockers}" if blockers else " blocked"
    refs = task.get("refs") or []
    line = join(
        [
            first,
            task.get("title"),
            f"refs {', '.join(refs)}" if refs else "no refs",
            f"@{name_of(task['assignee'])}" if task.get("assignee") else None,
        ]
    )
    return with_team_prefix(line, task, show_team)


def group_by_status(
    tasks: Sequence[Mapping[str, Any]], *, show_team: bool = False
) -> str:
    groups: Dict[str, List[Mapping[str, Any]]] = {}
    for task in tasks:
        groups.setdefault(str(task.get("status")), []).append(task)
    order = [s for s in _STATUS_ORDER if s in groups] + [
        s for s in groups if s not in _STATUS_ORDER
    ]
    lines: List[str] = []
    for status in order:
        lines.append(f"{status} ({len(groups[status])}):")
        lines += [
            f"  {format_task_line(t, show_team=show_team)}" for t in groups[status]
        ]
    return "\n".join(lines)


def _refs_detail_lines(task: Mapping[str, Any]) -> List[str]:
    detail = _items(task.get("refs_detail"))
    if detail:
        lines = []
        for ref in detail:
            line = f"  {ref.get('anchor')} {ref.get('text', '')}".rstrip()
            if ref.get("deprecated"):
                line += " (deprecated)"
            lines.append(line)
        return lines
    return [f"  {ref}" for ref in task.get("refs") or []]


def _verify_block(verify: Any) -> List[str]:
    if not verify:
        return []
    return ["verify:", "```", str(verify), "```"]


def format_task_detail(task: Mapping[str, Any], *, compact: bool = False) -> str:
    title = f"{task.get('key', '?')} {task.get('title', '')}".rstrip()
    lines = [f"{title} [{task.get('status')}]"]
    spec = task.get("spec") if isinstance(task.get("spec"), Mapping) else None
    lines += field_lines(
        [
            (
                "spec",
                (
                    join([spec.get("key"), spec.get("title")], " ")
                    + (f" [{spec.get('status')}]" if spec.get("status") else "")
                    if spec
                    else None
                ),
            ),
            ("priority", task.get("priority")),
            (
                "assignee",
                name_of(task.get("assignee")) if task.get("assignee") else None,
            ),
            ("blocked by", _refs_status(task.get("blocked_by")) or None),
        ]
    )
    if task.get("refs") or task.get("refs_detail"):
        lines.append("refs:")
        lines += _refs_detail_lines(task)
    else:
        lines.append("refs: none")
    if task.get("files"):
        lines.append("files:")
        lines += [f"  {path}" for path in task["files"]]
    lines += _verify_block(task.get("verify"))
    if not compact:
        lines += field_lines(
            [
                ("notes", task.get("notes")),
                ("depends on", _refs_status(task.get("depends_on")) or None),
                ("blocks", _refs_status(task.get("blocks")) or None),
                ("branch", task.get("branch_name")),
                ("pr", task.get("pr_url")),
            ]
        )
    elif task.get("notes"):
        lines.append(f"notes: {task['notes']}")
    return "\n".join(lines)


def format_task_start_context(task: Mapping[str, Any]) -> str:
    lines = []
    if task.get("refs") or task.get("refs_detail"):
        lines.append("refs:")
        lines += _refs_detail_lines(task)
    if task.get("files"):
        lines.append("files:")
        lines += [f"  {path}" for path in task["files"]]
    lines += _verify_block(task.get("verify"))
    if task.get("notes"):
        lines.append(f"notes: {task['notes']}")
    return "\n".join(lines)


def _cascade_line(kind: str, change: Any) -> Optional[str]:
    if not isinstance(change, Mapping) or not change.get("to"):
        return None
    key = change.get("key", "?")
    to = change["to"]
    if to == "done":
        return f"{kind} {key} is now done."
    if change.get("from") == "done":
        return f"{kind} {key} reopened → {to}."
    return f"{kind} {key} → {to}."


def format_task_transition(
    result: Mapping[str, Any], *, suffix: Optional[str] = None
) -> List[str]:
    """Lines for a ``TaskTransitionResult`` (C-04): task, cascades, warnings."""
    task: Mapping[str, Any] = result.get("task") or {}
    transition = result.get("transition") or {}
    to = transition.get("to") or task.get("status")
    line = f"{task.get('key', '?')} → {to}"
    if suffix:
        line += f" {suffix}"
    lines = [line]
    team = team_line(task.get("team"))
    if team:
        lines.append(team)
    for kind, key in (("Spec", "spec_transition"), ("Epic", "epic_transition")):
        cascade = _cascade_line(kind, result.get(key))
        if cascade:
            lines.append(cascade)
    warning = format_warnings(
        result.get("warnings"), scope=_spec_key(task), status=_spec_status(result)
    )
    if warning:
        lines.append(warning)
    return lines


def format_bulk_result(
    spec_ref: str,
    result: Mapping[str, Any],
    inputs: Sequence[Mapping[str, Any]],
) -> str:
    created = _items(result.get("created"))
    existing = _items(result.get("existing"))
    temp_map: Mapping[str, Any] = result.get("temp_id_map") or {}
    by_ref: Dict[str, Mapping[str, Any]] = {}
    for task in created + existing:
        for ref in (task.get("id"), task.get("key")):
            if ref:
                by_ref[str(ref)] = task
    existing_refs = {str(t.get("id")) for t in existing} | {
        str(t.get("key")) for t in existing
    }

    def key_of(temp_id: str) -> str:
        mapped = temp_map.get(temp_id)
        task = by_ref.get(str(mapped)) if mapped else None
        return str((task or {}).get("key") or mapped or temp_id)

    total = len(created) + len(existing)
    lines = [
        f"{total} tasks for {spec_ref} ({len(created)} created, "
        f"{len(existing)} already existed)"
    ]
    # Every task of the batch is in the spec's project: one line ([BR-10]).
    first = (created or existing or [{}])[0]
    team = team_line(first.get("team"))
    if team:
        lines.append(team)
    for item in inputs:
        temp_id = str(item.get("temp_id"))
        mapped = temp_map.get(temp_id)
        found = by_ref.get(str(mapped)) if mapped else None
        title = (found or {}).get("title") or item.get("title")
        line = f"{temp_id} → {key_of(temp_id)} {title}"
        deps = [key_of(dep) for dep in item.get("depends_on_temp_ids") or []]
        deps += [str(dep) for dep in item.get("depends_on_task_ids") or []]
        if deps:
            line += f" (after {', '.join(deps)})"
        if mapped and str(mapped) in existing_refs:
            line += " (existing, unchanged)"
        lines.append(line)
    coverage = result.get("coverage")
    if isinstance(coverage, Mapping) and coverage:
        lines.append(f"coverage: {coverage_counts(coverage)}")
    warnings = result.get("warnings")
    status = _bulk_spec_status(created + existing)
    warning = format_warnings(warnings, hint="does not block", status=status)
    following = _bulk_next(spec_ref, status)
    if warning:
        lines.append(warning)
        uncovered = ", ".join((warnings or {}).get("uncovered_acs") or [])
        lines.append(f"Next: create a task for {uncovered}, or {following}.")
    else:
        lines.append(f"Next: {following}.")
    return "\n".join(lines)


__all__ = [
    "format_bulk_result",
    "format_task_detail",
    "format_task_line",
    "format_task_start_context",
    "format_task_transition",
    "group_by_status",
]
