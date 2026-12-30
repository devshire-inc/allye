# SPDX-License-Identifier: Elastic-2.0
"""Plain-text formatters for specs, spec context, versions, diff, anchors."""

from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, List, Mapping, Optional

from allye_mcp.application.formatters.projects import (
    field_lines,
    header,
    join,
    name_of,
    project_ref,
    source_label,
    utc,
)
from allye_mcp.application.presenters import with_team_prefix

EPIC_DESCRIPTION_LIMIT = 1500
_ANCHOR_IN_TEXT = re.compile(r"\[((?:BR|AC|D|NFR|Q)-\d{2,})\]")
_ANCHOR_KINDS = ("BR", "AC", "D", "NFR", "Q")


def _items(value: Any) -> List[Mapping[str, Any]]:
    if not isinstance(value, (list, tuple)):
        return []
    return [item for item in value if isinstance(item, Mapping)]


def format_warnings(
    warnings: Any,
    *,
    scope: Optional[str] = None,
    hint: Optional[str] = None,
    status: Optional[str] = None,
) -> Optional[str]:
    """``Warning: uncovered ACs: AC-03, AC-05 (...)`` or ``None`` (D-29).

    A cancelled spec needs no coverage: its warning is never shown.
    """
    if status == "cancelled" or not isinstance(warnings, Mapping):
        return None
    uncovered = [str(a) for a in warnings.get("uncovered_acs") or [] if a]
    if not uncovered:
        return None
    where = f" in {scope}" if scope else ""
    tail = hint or "does not block; create tasks with refs, see tasks.task_create"
    return f"Warning: uncovered ACs{where}: {', '.join(uncovered)} ({tail})"


def format_open_items(items: Any) -> str:
    rendered: List[str] = []
    for item in _items(items):
        line = item.get("line")
        if item.get("type") == "needs_clarification":
            marker = item.get("marker") or "[NEEDS CLARIFICATION]"
            rendered.append(f"{marker} at line {line}")
        else:
            anchor = item.get("anchor") or "question"
            rendered.append(f"{anchor} (line {line})" if line else str(anchor))
    return ", ".join(rendered) if rendered else "none"


def is_resolved(anchor: Mapping[str, Any]) -> bool:
    """``Anchor.resolved``: a ``[Q-NN] (resolved) …`` question (API-computed)."""
    return anchor.get("resolved") is True


def resolved_questions(anchors: Any) -> List[str]:
    return [
        str(a.get("anchor"))
        for a in _items(anchors)
        if is_resolved(a) and not a.get("deprecated")
    ]


def _anchor_flags(anchor: Mapping[str, Any]) -> str:
    flags = [
        flag
        for flag, on in (
            ("resolved", is_resolved(anchor)),
            ("deprecated", anchor.get("deprecated")),
        )
        if on
    ]
    return f" ({', '.join(flags)})" if flags else ""


def format_spec_refs(refs: Any) -> str:
    rendered = [
        header(ref.get("key"), ref.get("title"), ref.get("status"))
        for ref in _items(refs)
    ]
    return ", ".join(rendered) if rendered else "none"


def _apps(apps: Any) -> Optional[str]:
    rendered = []
    for app in _items(apps):
        archived = app.get("archived") or app.get("archived_at")
        rendered.append(f"{app.get('name')}{' [archived]' if archived else ''}")
    return ", ".join(rendered) or None


def _task_stats(stats: Any) -> Optional[str]:
    if not isinstance(stats, Mapping) or stats.get("total") is None:
        return None
    cancelled = stats.get("cancelled") or 0
    active = stats["total"] - cancelled
    text = f"{stats.get('done', 0)}/{active} done"
    if cancelled:
        text += f" ({cancelled} cancelled)"
    return text


def format_spec_line(spec: Mapping[str, Any], *, show_team: bool = False) -> str:
    first = f"{spec.get('key', '?')} [{spec.get('status')}]"
    first = join([first, spec.get("type"), spec.get("priority")], " ")
    approvals = spec.get("approvals_on_current")
    approvals_text = None
    if approvals:
        approvals_text = f"{approvals} approval{'s' if approvals != 1 else ''}"
    version = spec.get("current_version")
    line = join(
        [
            first,
            spec.get("title"),
            (
                f"epic {spec['epic'].get('key')}"
                if isinstance(spec.get("epic"), Mapping)
                else None
            ),
            f"owner {name_of(spec.get('owner'))}" if spec.get("owner") else None,
            f"v{version}" if version else None,
            approvals_text,
        ]
    )
    return with_team_prefix(line, spec, show_team)


def _approvals(spec: Mapping[str, Any]) -> Optional[str]:
    version = spec.get("current_version")
    current = [
        a
        for a in _items(spec.get("approvals"))
        if a.get("is_current_version") or a.get("version") == version
    ]
    if not current and spec.get("approvals_on_current") is None:
        return None
    if not current:
        return f"v{version}: {spec.get('approvals_on_current') or 0}"
    who = []
    for approval in current:
        tags = [t for t in ("self" if approval.get("self_approval") else None,) if t]
        if approval.get("source"):
            tags.append(str(source_label(approval["source"])))
        label = name_of(approval.get("user")) or "?"
        entry = f"{label} ({', '.join(tags)})" if tags else label
        comment = " ".join(str(approval.get("comment") or "").split())
        if comment:
            entry += f': "{comment}"'
        who.append(entry)
    return f"v{version}: {len(current)} · {', '.join(who)}"


def format_spec_detail(
    spec: Mapping[str, Any],
    *,
    include_content: bool = True,
    resolved: Optional[List[str]] = None,
) -> str:
    """``resolved``: keys of the ``[Q-NN] (resolved)`` questions (from the
    anchors endpoint; ``SpecDetail`` only lists the open items)."""
    version = spec.get("current_version")
    lines = [
        header(
            spec.get("key"),
            spec.get("title"),
            spec.get("status"),
            f"v{version}" if version else None,
        )
    ]
    epic = spec.get("epic")
    deps = spec.get("dependencies") or {}
    lines += field_lines(
        [
            (
                "type",
                join(
                    [
                        spec.get("type"),
                        (
                            f"priority {spec['priority']}"
                            if spec.get("priority")
                            else None
                        ),
                        (
                            f"owner {name_of(spec.get('owner'))}"
                            if spec.get("owner")
                            else None
                        ),
                    ]
                ),
            ),
            ("approvals", _approvals(spec)),
            (
                "reviewers",
                ", ".join(str(name_of(r)) for r in _items(spec.get("reviewers")))
                or None,
            ),
            ("tags", ", ".join(spec.get("tags") or []) or None),
            ("apps", _apps(spec.get("apps"))),
            (
                "epic",
                (
                    header(epic.get("key"), epic.get("title"))
                    if isinstance(epic, Mapping)
                    else None
                ),
            ),
            (
                "depends on",
                (
                    format_spec_refs(deps.get("depends_on"))
                    if deps.get("depends_on")
                    else None
                ),
            ),
            (
                "consumed by",
                (
                    format_spec_refs(deps.get("consumers"))
                    if deps.get("consumers")
                    else None
                ),
            ),
            (
                "open items",
                (
                    format_open_items(spec.get("open_items"))
                    if "open_items" in spec
                    else None
                ),
            ),
            ("resolved questions", ", ".join(resolved or []) or None),
            ("tasks", _task_stats(spec.get("task_stats"))),
        ]
    )
    warning = format_warnings(spec.get("warnings"), status=spec.get("status"))
    if warning:
        lines.append(warning)
    if include_content:
        lines += ["", f"## Content (v{version})", spec.get("content") or "(empty)"]
    return "\n".join(lines)


def format_spec_version(
    spec_ref: str, version: Mapping[str, Any], *, include_content: bool = True
) -> str:
    label = "current" if version.get("is_current") else "historical"
    lines = [
        f"{spec_ref} v{version.get('version')} ({label}) {version.get('title', '')}".rstrip()
    ]
    lines += field_lines(
        [
            ("by", name_of(version.get("created_by"))),
            ("at", utc(version.get("created_at"))),
            ("change note", version.get("change_note")),
        ]
    )
    if include_content:
        lines += ["", version.get("content") or "(empty)"]
    return "\n".join(lines)


def coverage_counts(coverage: Mapping[str, Any]) -> str:
    covered = len(_items(coverage.get("covered")))
    uncovered = _items(coverage.get("uncovered"))
    total = covered + len(uncovered)
    without_refs = [t.get("key") for t in _items(coverage.get("tasks_without_refs"))]
    return join(
        [
            f"{covered}/{total} AC",
            (
                f"uncovered: {', '.join(str(u.get('anchor')) for u in uncovered)}"
                if uncovered
                else None
            ),
            f"tasks without refs: {', '.join(str(k) for k in without_refs) or 'none'}",
        ]
    )


def format_coverage(spec_ref: str, coverage: Mapping[str, Any]) -> str:
    lines = [f"{spec_ref} coverage: {coverage_counts(coverage)}"]
    for item in _items(coverage.get("covered")):
        keys = ", ".join(item.get("task_keys") or [])
        lines.append(f"covered {item.get('anchor')} → {keys}")
    for item in _items(coverage.get("uncovered")):
        lines.append(f"uncovered {item.get('anchor')} {item.get('text', '')}".rstrip())
    for item in _items(coverage.get("deprecated_refs")):
        lines.append(f"deprecated ref: {item.get('task_key')} → {item.get('anchor')}")
    uncovered = [str(u.get("anchor")) for u in _items(coverage.get("uncovered"))]
    if uncovered:
        refs = ", ".join(f'"{a}"' for a in uncovered)
        lines.append(f"Next: tasks.task_create spec={spec_ref} refs=[{refs}]")
    return "\n".join(lines)


def _task_context_line(task: Mapping[str, Any]) -> str:
    status = str(task.get("status"))
    tags = [status]
    if task.get("assignee"):
        tags = [f"{status} @{name_of(task['assignee'])}"]
    if task.get("blocked"):
        blockers = ", ".join(str(b.get("key")) for b in _items(task.get("blocked_by")))
        tags.append(f"blocked by {blockers}" if blockers else "blocked")
    refs = task.get("refs") or []
    return join(
        [
            f"{task.get('key')} [{', '.join(tags)}] {task.get('title', '')}".rstrip(),
            f"refs {', '.join(refs)}" if refs else "no refs",
        ]
    )


def _context_approvals(
    context: Mapping[str, Any], spec: Mapping[str, Any], version: Any
) -> Optional[str]:
    """``approvals v4: 1 (Ana, self)`` from ``SpecContext.approvals``."""
    summary = context.get("approvals")
    if isinstance(summary, Mapping):
        count = summary.get("count") or 0
        who = [
            f"{a.get('name') or a.get('id')}{', self' if a.get('self_approval') else ''}"
            for a in _items(summary.get("approvers"))
        ]
        rendered = f"approvals v{version}: {count}"
        return rendered + (f" ({'; '.join(who)})" if who else "")
    approvals = spec.get("approvals_on_current")
    return f"approvals v{version}: {approvals}" if approvals is not None else None


def format_spec_context(
    context: Mapping[str, Any],
    *,
    include_content: bool = True,
    include_done_tasks: bool = True,
) -> str:
    spec: Mapping[str, Any] = context.get("spec") or {}
    key = spec.get("key", "?")
    version = spec.get("current_version")
    status = spec.get("status")
    project = context.get("project")
    if isinstance(project, Mapping) and project.get("key"):
        project_label: Optional[str] = header(project.get("key"), project.get("name"))
    else:
        # Never the key prefix: migrated specs keep legacy keys (OLD-12 in APP).
        project_label = project_ref(spec)
    epic = context.get("epic") if isinstance(context.get("epic"), Mapping) else None
    deps = context.get("dependencies") or spec.get("dependencies") or {}
    coverage = context.get("coverage") or {}

    lines = [header(key, spec.get("title"), status, f"v{version}" if version else None)]
    lines.append(
        join(
            [
                f"type: {spec.get('type')}" if spec.get("type") else None,
                f"priority: {spec.get('priority')}" if spec.get("priority") else None,
                f"owner: {name_of(spec.get('owner'))}" if spec.get("owner") else None,
                _context_approvals(context, spec, version),
            ]
        )
    )
    lines.append(
        join(
            [
                f"project: {project_label}" if project_label else None,
                (
                    "epic: "
                    + header(epic.get("key"), epic.get("title"), epic.get("status"))
                    if epic
                    else "epic: none"
                ),
            ]
        )
    )
    apps = []
    # SpecContext.apps = apps linked to the spec (archived links included).
    for app in _items(context.get("apps")):
        where = join([app.get("repository_url"), app.get("default_branch")], " @ ")
        label = f"{app.get('name')} ({where})" if where else str(app.get("name"))
        if app.get("archived_at"):
            label += " [archived]"
        apps.append(label)
    lines.append(f"apps: {join(apps) or 'none'}")
    lines.append(f"depends on: {format_spec_refs(deps.get('depends_on'))}")
    lines.append(f"consumed by: {format_spec_refs(deps.get('consumers'))}")
    open_items = context.get("open_items", spec.get("open_items"))
    lines.append(f"open items: {format_open_items(open_items)}")
    resolved = resolved_questions(context.get("anchors"))
    if resolved:
        lines.append(f"resolved questions: {', '.join(resolved)}")
    if coverage:
        lines.append(f"coverage: {coverage_counts(coverage)}")
    warnings = context.get("warnings") or spec.get("warnings")
    uncovered = (
        []
        if status == "cancelled"
        else list((warnings or {}).get("uncovered_acs") or [])
    )
    quoted = ", ".join(f'"{anchor}"' for anchor in uncovered)
    warning = format_warnings(
        warnings,
        hint=f"does not block; create a task with refs [{quoted}]",
        status=status,
    )
    if warning:
        lines.append(warning)

    if epic:
        description = (epic.get("description") or "").rstrip()
        if len(description) > EPIC_DESCRIPTION_LIMIT:
            description = (
                description[:EPIC_DESCRIPTION_LIMIT].rstrip()
                + " … (truncated, see epics.epic_get)"
            )
        lines += ["", f"## Epic {epic.get('key')}: {epic.get('title')}"]
        if description:
            lines.append(description)

    anchors = _items(context.get("anchors"))
    active = [a for a in anchors if not a.get("deprecated")]
    deprecated = [str(a.get("anchor")) for a in anchors if a.get("deprecated")]
    lines += ["", "## Anchors (active)"]
    for anchor in active:
        refs = anchor.get("referenced_by") or []
        target = ", ".join(refs) if refs else "(no task)"
        lines.append(
            f"{anchor.get('anchor')} {anchor.get('text', '')}{_anchor_flags(anchor)}"
            f" → {target}"
        )
    if not active:
        lines.append("none")
    if deprecated:
        lines.append(f"deprecated: {', '.join(deprecated)}")

    tasks = _items(context.get("tasks"))
    visible = [t for t in tasks if t.get("status") != "cancelled"]
    done = [t for t in visible if t.get("status") == "done"]
    cancelled = len(tasks) - len(visible)
    title = f"## Tasks ({len(done)}/{len(visible)} done"
    title += f", {cancelled} cancelled hidden)" if cancelled else ")"
    lines += ["", title]
    for task in visible:
        if task.get("status") == "done" and not include_done_tasks:
            continue
        lines.append(_task_context_line(task))
        if task.get("status") != "done":
            if task.get("files"):
                lines.append(f"  files: {', '.join(task['files'])}")
            if task.get("verify"):
                lines.append(f"  verify: {task['verify']}")
    if not visible:
        lines.append("none")

    lines += ["", "## Next"]
    ready = [t for t in visible if t.get("status") == "todo" and not t.get("blocked")]
    if status in ("approved", "in_progress") and ready:
        first = ready[0].get("key")
        lines.append(
            f"ready to start: {', '.join(str(t.get('key')) for t in ready)} "
            f"(tasks.task_start task={first})"
        )
    elif status == "cancelled":
        lines.append(f"spec is cancelled: specs.spec_reopen spec={key} to resume.")
    elif status == "done":
        lines.append(
            f"spec is done: specs.spec_reopen spec={key} only if work resumes."
        )
    elif status not in ("approved", "in_progress"):
        lines.append(
            f"spec is {status}: tasks can start only after approval "
            "(approved/in_progress)."
        )
    else:
        lines.append("no ready task (todo tasks are blocked or none left).")
    for anchor in uncovered:
        lines.append(
            f'uncovered {anchor} → create a task with refs ["{anchor}"] '
            "(tasks.task_create)"
        )

    if include_content:
        lines += ["", f"## Content (v{version})", spec.get("content") or "(empty)"]
    return "\n".join(lines)


def format_versions(spec_ref: str, versions: Iterable[Mapping[str, Any]]) -> str:
    rows = sorted(_items(versions), key=lambda v: v.get("version") or 0, reverse=True)
    if not rows:
        return f"{spec_ref}: no versions."
    flagged = [row.get("version") for row in rows if row.get("is_current")]
    current = flagged[0] if flagged else rows[0].get("version")
    lines = [f"{spec_ref} versions ({len(rows)})"]
    for row in rows:
        created = utc(row.get("created_at"))
        note = row.get("change_note")
        approvals = row.get("approvals_count")
        lines.append(
            join(
                [
                    f"v{row.get('version')}"
                    + (" (current)" if row.get("version") == current else ""),
                    created,
                    name_of(row.get("created_by")),
                    f'"{note}"' if note else None,
                    f"{approvals} approval(s)" if approvals else None,
                ]
            )
        )
    return "\n".join(lines)


def format_diff(spec_ref: str, diff: Mapping[str, Any], *, max_lines: int = 400) -> str:
    stats = diff.get("stats") or {}
    head = f"{spec_ref} v{diff.get('from')} → v{diff.get('to')}"
    summary = join(
        [
            f"+{stats.get('additions', 0)} -{stats.get('deletions', 0)}",
            "title changed" if diff.get("title_changed") else None,
        ]
    )
    body: List[str] = []
    added: List[str] = []
    removed: List[str] = []
    for hunk in _items(diff.get("hunks")):
        body.append(
            f"@@ -{hunk.get('old_start')},{hunk.get('old_lines')} "
            f"+{hunk.get('new_start')},{hunk.get('new_lines')} @@"
        )
        for line in _items(hunk.get("lines")):
            kind = line.get("type")
            text = str(line.get("text", ""))
            prefix = {"add": "+", "del": "-"}.get(str(kind), " ")
            body.append(f"{prefix}{text}")
            if kind == "add":
                added += _ANCHOR_IN_TEXT.findall(text)
            elif kind == "del":
                removed += _ANCHOR_IN_TEXT.findall(text)
    truncated = len(body) > max_lines
    if truncated:
        hidden = len(body) - max_lines
        body = body[:max_lines]
    lines = [head, summary]
    title = diff.get("title")
    if diff.get("title_changed") and isinstance(title, Mapping):
        lines.append(f'title: "{title.get("from")}" → "{title.get("to")}"')
    if body:
        lines += ["```diff", *body, "```"]
    else:
        lines.append("(no content changes)")
    if truncated:
        lines.append(
            f"Warning: diff truncated ({hidden} more lines); raise max_lines to see all."
        )
    new_anchors = sorted(set(added) - set(removed))
    gone = sorted(set(removed) - set(added))
    if new_anchors:
        lines.append(f"anchors added: {', '.join(new_anchors)}")
    if gone:
        lines.append(f"anchors removed (deprecated): {', '.join(gone)}")
    return "\n".join(lines)


def format_anchors(
    spec_ref: str, anchors: Iterable[Mapping[str, Any]], *, kind: Optional[str] = None
) -> str:
    rows = [a for a in _items(anchors) if not kind or a.get("kind") == kind]
    if not rows:
        return f"{spec_ref}: no anchors{' of kind ' + kind if kind else ''}."
    groups: Dict[str, List[Mapping[str, Any]]] = {}
    for row in rows:
        groups.setdefault(str(row.get("kind")), []).append(row)
    order = [k for k in _ANCHOR_KINDS if k in groups] + [
        k for k in groups if k not in _ANCHOR_KINDS
    ]
    lines = [f"{spec_ref} anchors ({len(rows)})"]
    for group in order:
        lines.append(f"{group}:")
        for row in groups[group]:
            line = f"  {row.get('anchor')}  {row.get('text', '')}".rstrip()
            line += _anchor_flags(row)
            refs = row.get("referenced_by") or []
            if refs:
                line += f" → {', '.join(refs)}"
            lines.append(line)
    return "\n".join(lines)


def idle_days(value: Any, now: datetime) -> Optional[int]:
    if not value:
        return None
    try:
        then = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    if then.tzinfo is None:
        then = then.replace(tzinfo=timezone.utc)
    return max(0, (now - then).days)


def format_stale_line(
    spec: Mapping[str, Any], now: datetime, *, show_team: bool = False
) -> str:
    idle = idle_days(spec.get("last_activity_at") or spec.get("updated_at"), now)
    stats = spec.get("task_stats") or {}
    tasks = None
    if stats.get("total") is not None:
        active = stats["total"] - (stats.get("cancelled") or 0)
        tasks = f"tasks {stats.get('done', 0)}/{active} done"
    line = join(
        [
            spec.get("key"),
            spec.get("title"),
            spec.get("status"),
            f"idle {idle}d" if idle is not None else None,
            tasks,
        ]
    )
    return with_team_prefix(line, spec, show_team)


_SUBMIT_SCOPE = "submit"


def _flag(value: Any) -> str:
    return "true" if value is True else "false"


def _refs_part(label: str, refs: Any) -> Optional[str]:
    if isinstance(refs, str):
        refs = [refs]
    elif not isinstance(refs, (list, tuple)):
        refs = []
    values = [str(r) for r in refs if r]
    return f"{label} {', '.join(values)}" if values else None


def _invalid_refs_lines(error: Mapping[str, Any]) -> List[str]:
    lines: List[str] = []
    for item in _items(error.get("items")):
        temp_id = item.get("temp_id")
        who = str(temp_id) if temp_id else f"#{item.get('index', '?')}"
        parts = [
            part
            for part in (
                _refs_part("unknown", item.get("unknown")),
                _refs_part("deprecated", item.get("deprecated")),
            )
            if part
        ]
        lines.append(f"  {who}: {'; '.join(parts) or 'no invalid refs'}")
    if not lines:
        parts = [
            part
            for part in (
                _refs_part("unknown", error.get("unknown")),
                _refs_part("deprecated", error.get("deprecated")),
            )
            if part
        ]
        if parts:
            lines.append(f"  {'; '.join(parts)}")
    return lines


def _validation_error_lines(error: Mapping[str, Any]) -> List[str]:
    code = error.get("code") or "ERROR"
    message = error.get("message")
    head = f"- {code}: {message}" if message else f"- {code}"
    if code == "SPEC_DUPLICATE_ANCHOR":
        anchors = _refs_part("anchors:", error.get("anchors"))
        return [f"{head} ({anchors})" if anchors else head]
    if code == "TASK_INVALID_REFS":
        return [head, *_invalid_refs_lines(error)]
    return [head]


def _anchor_counts(anchors: Any) -> str:
    counts: Dict[str, int] = {}
    for anchor in _items(anchors):
        kind = anchor.get("kind") or str(anchor.get("id") or "").split("-")[0]
        if kind:
            counts[str(kind)] = counts.get(str(kind), 0) + 1
    if not counts:
        return "Anchors: none"
    order = [k for k in _ANCHOR_KINDS if k in counts] + [
        k for k in counts if k not in _ANCHOR_KINDS
    ]
    total = sum(counts.values())
    return f"Anchors ({total}): " + ", ".join(f"{k} {counts[k]}" for k in order)


def format_validation_report(report: Mapping[str, Any]) -> str:
    """Draft validation report (``POST /api/specs/validate``); never echoes the
    content. Verdict first, then create errors, submit readiness (errors and
    open items), warnings with their line, and anchor counts by kind."""
    errors = _items(report.get("errors"))
    create = [e for e in errors if e.get("scope") != _SUBMIT_SCOPE]
    submit = [e for e in errors if e.get("scope") == _SUBMIT_SCOPE]
    lines = [
        f"Verdict: valid={_flag(report.get('valid'))}, "
        f"submit_ready={_flag(report.get('submit_ready'))}"
    ]
    if create:
        lines.append(f"Create errors ({len(create)}):")
        for error in create:
            lines += _validation_error_lines(error)
    open_items = _items(report.get("open_items"))
    if submit or open_items:
        lines.append(f"Submit readiness ({len(submit)}):")
        for error in submit:
            lines += _validation_error_lines(error)
        if open_items:
            lines.append(f"open items: {format_open_items(open_items)}")
    warnings = _items(report.get("warnings"))
    if warnings:
        lines.append(f"Warnings ({len(warnings)}):")
        for warning in warnings:
            line = warning.get("line")
            where = f" line {line}" if line is not None else ""
            message = warning.get("message")
            tail = f": {message}" if message else ""
            lines.append(f"- {warning.get('code') or 'WARNING'}{where}{tail}")
    lines.append(_anchor_counts(report.get("anchors")))
    return "\n".join(lines)


__all__ = [
    "EPIC_DESCRIPTION_LIMIT",
    "coverage_counts",
    "format_anchors",
    "format_coverage",
    "format_diff",
    "format_open_items",
    "format_spec_context",
    "format_spec_detail",
    "format_spec_line",
    "format_spec_refs",
    "format_spec_version",
    "format_stale_line",
    "format_validation_report",
    "format_versions",
    "format_warnings",
    "idle_days",
    "is_resolved",
    "resolved_questions",
]
