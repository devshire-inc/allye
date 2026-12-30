# SPDX-License-Identifier: Elastic-2.0
"""Plain-text formatters for projects, apps, overview and epics.

Output style shared by the Projects tools: first line ``<KEY> <title>
[<status>]``, then ``field: value`` pairs only when there is a value, one
line per list item, no emoji.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, List, Mapping, Optional

from allye_mcp.application.presenters import team_label, team_prefix

SEP = " · "


def join(parts: Iterable[Any], sep: str = SEP) -> str:
    return sep.join(str(part) for part in parts if part not in (None, "", []))


def name_of(value: Any) -> Optional[str]:
    if isinstance(value, Mapping):
        return value.get("name") or value.get("key") or value.get("id")
    return value if value else None


_SOURCE_LABELS = {"migration": "migrated"}


def source_label(source: Any) -> Optional[str]:
    """Display label of an approval/activity ``source`` (``migration`` →
    ``migrated``: records carried over from the legacy tracker)."""
    if not source:
        return None
    return _SOURCE_LABELS.get(str(source), str(source))


def project_ref(entity: Mapping[str, Any]) -> Optional[str]:
    """Project key of an entity from its payload (``project.key``, then
    ``project_key``). Never derived from the entity key: migrated specs and
    tasks keep legacy keys (``OLD-12`` inside project ``APP``)."""
    project = entity.get("project")
    if isinstance(project, Mapping) and project.get("key"):
        return str(project["key"])
    if entity.get("project_key"):
        return str(entity["project_key"])
    return None


def field_lines(pairs: Iterable[tuple]) -> List[str]:
    return [f"{label}: {value}" for label, value in pairs if value not in (None, "")]


def utc(value: Any) -> Optional[str]:
    """``2026-10-01 14:05 UTC`` from an API timestamp (ISO 8601, any offset)."""
    if not value:
        return None
    raw = str(value)
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return raw
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def header(key: Any, title: Any, status: Any = None, suffix: Any = None) -> str:
    line = join([key, title], " ")
    if status:
        line += f" [{status}]"
    if suffix:
        line += f" {suffix}"
    return line


def pct(value: Any) -> Optional[str]:
    if isinstance(value, (int, float)):
        return f"{value:g}%"
    return None


def progress(value: Any, unit: str = "") -> Optional[str]:
    if not isinstance(value, Mapping):
        return None
    done, total = value.get("done"), value.get("total")
    if done is None or total is None:
        return None
    return f"{done}/{total}{(' ' + unit) if unit else ''}"


# Projects ---------------------------------------------------------------


def format_project_line(project: Mapping[str, Any]) -> str:
    specs = project.get("specs_count")
    specs_part = None
    if specs is not None:
        done = pct(project.get("specs_done_percent"))
        specs_part = f"specs {specs}" + (f" ({done} done)" if done else "")
    apps = [
        app.get("name")
        for app in project.get("apps") or []
        if isinstance(app, Mapping) and not app.get("archived_at")
    ]
    first = f"{project.get('key', '?')}  {project.get('name', '')}".rstrip()
    if project.get("status"):
        first += f" [{project['status']}]"
    label = team_prefix(project.get("team"))
    team_text = f"team {label}" if label else None
    return join(
        [first, team_text, specs_part, f"apps: {', '.join(apps)}" if apps else None]
    )


def format_app_line(app: Mapping[str, Any]) -> str:
    description = " ".join(str(app.get("description") or "").split())
    line = join(
        [
            app.get("name"),
            app.get("repository_url"),
            app.get("default_branch"),
            description,
        ]
    )
    if app.get("archived_at"):
        line += " [archived]"
    return line


def format_project_detail(project: Mapping[str, Any]) -> str:
    lines = [header(project.get("key"), project.get("name"), project.get("status"))]
    tasks = None
    if project.get("tasks_total") is not None:
        tasks = f"{project.get('tasks_done', 0)}/{project['tasks_total']} done"
    specs = None
    if project.get("specs_count") is not None:
        specs = f"{project.get('specs_done', 0)}/{project['specs_count']} done"
        done = pct(project.get("specs_done_percent"))
        if done:
            specs += f" ({done})"
    lines += field_lines(
        [
            ("id", project.get("id")),
            ("team", name_of(project.get("team"))),
            ("description", project.get("description")),
            ("specs", specs),
            ("tasks", tasks),
        ]
    )
    apps = [app for app in project.get("apps") or [] if isinstance(app, Mapping)]
    if apps:
        lines.append("apps:")
        lines += [f"  {format_app_line(app)}" for app in apps]
    lines.append(f"Next: specs.spec_list project={project.get('key', '<KEY>')}")
    return "\n".join(lines)


def _overview_totals(overview: Mapping[str, Any]) -> List[Optional[str]]:
    """``specs 5/11 done (45%)``, ``cancelled 1``, ``tasks 25/38 done``.

    Totals exclude cancelled items (``specs_count``, ``tasks_total``); an
    older API without them falls back to ``specs_total`` (cancelled included).
    """
    done_pct = pct(overview.get("specs_done_percent"))
    count = overview.get("specs_count")
    specs: Optional[str]
    if count is not None:
        specs = f"specs {overview.get('specs_done', 0)}/{count} done"
        if done_pct:
            specs = f"{specs} ({done_pct})"
    else:
        total = overview.get("specs_total")
        specs = join(
            [
                f"specs {total}" if total is not None else None,
                f"done {done_pct}" if done_pct else None,
            ]
        )
    cancelled = overview.get("specs_cancelled")
    tasks_total = overview.get("tasks_total")
    return [
        specs or None,
        f"cancelled {cancelled}" if cancelled else None,
        (
            f"tasks {overview.get('tasks_done', 0)}/{tasks_total} done"
            if tasks_total is not None
            else None
        ),
    ]


def format_overview(project: str, overview: Mapping[str, Any]) -> str:
    avg = overview.get("avg_approved_to_done_days")
    velocity = overview.get("velocity_specs_per_week")
    kpis = join(
        [
            *_overview_totals(overview),
            f"velocity {velocity:g}/wk" if isinstance(velocity, (int, float)) else None,
            f"avg approved→done {avg:g}d" if isinstance(avg, (int, float)) else None,
        ]
    )
    lines = [f"{project} overview", kpis] if kpis else [f"{project} overview"]
    for label, key in (("specs", "specs_by_status"), ("tasks", "tasks_by_status")):
        counts: Dict[str, Any] = overview.get(key) or {}
        rendered = join(f"{status} {n}" for status, n in counts.items() if n)
        if rendered:
            lines.append(f"{label}: {rendered}")
    epics = [e for e in overview.get("epics") or [] if isinstance(e, Mapping)]
    if epics:
        lines.append("epics:")
        for epic in epics:
            lines.append(
                "  "
                + join(
                    [
                        header(epic.get("key"), epic.get("title"), epic.get("status")),
                        progress(epic.get("progress")),
                    ],
                    " ",
                )
            )
    return "\n".join(lines)


# Repository resolution ([D-01]) -------------------------------------------

_RESOLVE_FIELDS = ("repository_url", "status", "match", "candidates")


def _mapping(value: Any) -> Mapping[str, Any]:
    return value if isinstance(value, Mapping) else {}


def _team_label(team: Mapping[str, Any]) -> Optional[str]:
    """``<name> [<prefix>]`` (the shared label; the id stands in for a
    missing name)."""
    if not team:
        return None
    return team_label({**team, "name": team.get("name") or team.get("id")})


def _project_label(project: Mapping[str, Any]) -> str:
    return join([project.get("key"), project.get("name")], " ") or "?"


def _match_lines(match: Mapping[str, Any]) -> List[str]:
    project = _mapping(match.get("project"))
    app = _mapping(match.get("app"))
    team = _mapping(match.get("team"))
    project_text = _project_label(project)
    if project.get("id"):
        project_text += f" ({project['id']})"
    if app:
        app_text = join(
            [
                f"{app.get('name')} ({app.get('id')})",
                app.get("repository_url"),
                app.get("default_branch"),
            ]
        )
    else:
        app_text = (
            f"no single app (several apps of {project.get('key', 'the project')} "
            "share this URL)"
        )
    team_text = _team_label(team)
    if team_text and team.get("id"):
        team_text += f" ({team['id']})"
    return field_lines(
        [("project", project_text), ("app", app_text), ("team", team_text)]
    )


def _candidate_line(index: int, candidate: Mapping[str, Any]) -> str:
    app = _mapping(candidate.get("app"))
    team = _team_label(_mapping(candidate.get("team")))
    return f"  {index}. " + join(
        [
            _project_label(_mapping(candidate.get("project"))),
            f"app {app.get('name')}" if app else "no single app",
            f"team {team}" if team else None,
        ]
    )


def format_resolve(result: Mapping[str, Any]) -> str:
    """``project_resolve`` result: text, then one JSON block of [D-01]."""
    fields: Dict[str, Any] = {name: result.get(name) for name in _RESOLVE_FIELDS}
    fields["candidates"] = list(fields["candidates"] or [])
    url = fields["repository_url"] or "?"
    status = fields["status"] or "?"
    lines = [f"Repository {url}: {status}"]
    if status == "resolved":
        lines += _match_lines(_mapping(fields["match"]))
    elif status == "ambiguous":
        candidates = [_mapping(c) for c in fields["candidates"]]
        lines.append(f"Several projects use this repository ({len(candidates)}):")
        lines += [_candidate_line(i, c) for i, c in enumerate(candidates, 1)]
        lines.append(
            "Next: ask the user which project this repository belongs to, then "
            "use that project's KEY."
        )
    elif status == "not_found":
        lines.append("No app of a project you can read has this repository URL.")
        lines.append(
            "Next: link it with projects.app_update project=<KEY> app=<name> "
            f"repository_url={url}, or add a .allye/project.json link in the "
            "repository."
        )
    lines += ["```json", json.dumps(fields, indent=2, ensure_ascii=False), "```"]
    return "\n".join(lines)


# Epics ------------------------------------------------------------------


def format_epic_line(epic: Mapping[str, Any]) -> str:
    first = f"{epic.get('key', '?')}  {epic.get('title', '')}".rstrip()
    if epic.get("status"):
        first += f" [{epic['status']}]"
    done = progress(epic.get("progress"), "specs done")
    return join([first, done], " ")


def format_epic_detail(
    epic: Mapping[str, Any], *, include_description: bool = True
) -> str:
    lines = [header(epic.get("key"), epic.get("title"), epic.get("status"))]
    prog = epic.get("progress")
    progress_text = progress(prog, "specs done")
    if progress_text and isinstance(prog, Mapping) and prog.get("percent") is not None:
        progress_text += f" ({pct(prog.get('percent'))})"
    lines += field_lines([("id", epic.get("id")), ("progress", progress_text)])
    if include_description and epic.get("description"):
        lines += ["", epic["description"].rstrip(), ""]
    specs = [s for s in epic.get("specs") or [] if isinstance(s, Mapping)]
    if specs:
        lines.append(f"specs ({len(specs)}):")
        for spec in specs:
            lines.append(
                "  "
                + join(
                    [
                        f"{spec.get('key')} [{spec.get('status')}] {spec.get('type', '')}".rstrip(),
                        spec.get("title"),
                    ]
                )
            )
    else:
        lines.append("specs: none")
    lines.append(_epic_next(epic, specs))
    return "\n".join(lines)


def _epic_next(epic: Mapping[str, Any], specs: List[Mapping[str, Any]]) -> str:
    key = epic.get("key", "<KEY>")
    status = epic.get("status")
    if status == "cancelled":
        return (
            f"Next: epics.epic_reopen epic={key} to reactivate it (a cancelled "
            "epic accepts no new specs)."
        )
    if status == "done":
        return (
            "Next: nothing; the epic is done (specs.spec_reopen on one of its "
            "specs if work resumes)."
        )
    by_status: Dict[str, List[str]] = {}
    for spec in specs:
        by_status.setdefault(str(spec.get("status")), []).append(str(spec.get("key")))
    drafts = by_status.get("draft")
    if drafts:
        return (
            f"Next: specs.spec_submit spec={drafts[0]} when ready "
            f"(draft: {', '.join(drafts)})"
        )
    in_review = by_status.get("in_review")
    if in_review:
        return f"Next: ask the user to review and approve {', '.join(in_review)}."
    return f"Next: specs.spec_create epic={key}"


__all__ = [
    "SEP",
    "field_lines",
    "format_app_line",
    "format_epic_detail",
    "format_epic_line",
    "format_overview",
    "format_project_detail",
    "format_project_line",
    "format_resolve",
    "header",
    "join",
    "name_of",
    "pct",
    "progress",
    "utc",
]
