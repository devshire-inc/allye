# SPDX-License-Identifier: Elastic-2.0
"""Turn Projects API errors into actionable English messages for agents.

The API (allye-api plan §6.7) answers business-rule violations with 400/409/422
and ``{code, message, details}``. The API ``message`` is kept as the first
line; this module adds structured details and a ``Next:`` hint per code.
A 403 reaches here only with a business code (MISSING_PERMISSION,
FORBIDDEN_TEAM, COMMENT_NOT_AUTHOR, PLAN_LIMIT_REACHED); any other 403 is ``McpHttpError``
(MCP_FORBIDDEN) raised by the client.
"""

from __future__ import annotations

import re
from typing import Any, Callable, Dict, List, Mapping, Optional

from allye_mcp.application.tool_base import ToolResponse, format_team_choices
from allye_mcp.domain.plan_limits import PLAN_LIMIT_CODE, explain_plan_limit
from allye_mcp.infrastructure.allye_api.client import AllyeApiError

# Fallback when ``details.allowed_actions`` is missing. Mirrors the API state
# machines (allye-api specs/tasks ``ALLOWED_ACTIONS``); the API itself sends
# route-form names (``back-to-draft``, ``request-changes``) that ``_mcp_action``
# maps to tool actions.
SPEC_ALLOWED_ACTIONS: Dict[str, List[str]] = {
    "draft": ["spec_submit", "spec_cancel"],
    "in_review": [
        "spec_back_to_draft",
        "spec_approve",
        "spec_remove_approval",
        "spec_cancel",
    ],
    "approved": ["spec_remove_approval", "spec_cancel"],
    "in_progress": ["spec_remove_approval", "spec_cancel"],
    "done": ["spec_reopen"],
    "cancelled": ["spec_reopen"],
}
TASK_ALLOWED_ACTIONS: Dict[str, List[str]] = {
    "todo": ["task_start", "task_cancel"],
    "in_progress": ["task_stop", "task_submit", "task_cancel"],
    "in_review": ["task_request_changes", "task_complete", "task_cancel"],
    "done": ["task_reopen"],
    "cancelled": ["task_reopen"],
}
EPIC_ALLOWED_ACTIONS: Dict[str, List[str]] = {
    "planned": ["epic_cancel"],
    "in_progress": ["epic_cancel"],
    "done": [],
    "cancelled": ["epic_reopen"],
}

_PREFIX = re.compile(r"^HTTP \d{3} calling \S+?:\s*")


def clean_api_message(exc: AllyeApiError) -> str:
    if exc.api_message:
        return exc.api_message.strip()
    return _PREFIX.sub("", str(exc)).strip() or "Request failed."


def _mcp_action(entity: str, name: str) -> str:
    name = str(name).replace("-", "_")
    prefix = f"{entity}_"
    return name if name.startswith(prefix) else prefix + name


def _allowed(
    entity: str, details: Mapping[str, Any], table: Dict[str, List[str]]
) -> Optional[str]:
    raw = details.get("allowed_actions")
    state = details.get("from")
    if isinstance(raw, list):
        actions = [_mcp_action(entity, item) for item in raw]
    elif isinstance(state, str) and state in table:
        actions = table[state]
    else:
        return None
    where = f" from {state}" if state else ""
    return f"Allowed{where}: {', '.join(actions) if actions else 'none'}."


def _keys(items: Any) -> List[str]:
    keys: List[str] = []
    for item in items or []:
        if isinstance(item, Mapping):
            key = item.get("key") or item.get("id") or "?"
            status = item.get("status")
            keys.append(f"{key} ({status})" if status else str(key))
        else:
            keys.append(str(item))
    return keys


def _open_items(details: Mapping[str, Any]) -> List[str]:
    """``Q-02 (line 12)``, ``[NEEDS CLARIFICATION] at line 41`` from
    ``details.open_items`` (``{type, anchor|marker, line}``)."""
    rendered: List[str] = []
    for item in details.get("open_items") or []:
        if not isinstance(item, Mapping):
            continue
        line = item.get("line")
        if item.get("type") == "needs_clarification":
            marker = str(item.get("marker") or "[NEEDS CLARIFICATION]")
            rendered.append(f"{marker} at line {line}" if line else marker)
        else:
            anchor = str(item.get("anchor") or "question")
            rendered.append(f"{anchor} (line {line})" if line else anchor)
    return rendered


Hint = Callable[[Mapping[str, Any], str, str], List[str]]


# The usual next step of a task in each status (TASK_INVALID_TRANSITION).
TASK_NEXT_ACTION: Dict[str, str] = {
    "todo": "task_start",
    "in_progress": "task_submit",
    "in_review": "task_complete",
    "done": "task_reopen",
    "cancelled": "task_reopen",
}


def _transition(
    entity: str,
    table: Dict[str, List[str]],
    next_action: Optional[Dict[str, str]] = None,
) -> Hint:
    def hint(details: Mapping[str, Any], action: str, subject: str) -> List[str]:
        state = details.get("from")
        lines = []
        if state:
            lines.append(f"{action} is not allowed from {state}.")
        allowed = _allowed(entity, details, table)
        if allowed:
            lines.append(allowed)
        follow = (next_action or {}).get(str(state))
        if follow and follow != action:
            lines.append(f"Next: {entity}s.{follow} {entity}={subject}")
        return lines

    return hint


def _const(*lines: str) -> Hint:
    return lambda details, action, subject: [
        line.format(subject=subject) for line in lines
    ]


RESOLVE_QUESTIONS_HINT = (
    "mark answered questions as `[Q-NN] (resolved) …` or remove them"
)


def _open_items_hint(details: Mapping[str, Any], action: str, subject: str):
    items = _open_items(details)
    lines = [f"Open items: {', '.join(items)}"] if items else []
    lines.append(
        f"Next: {RESOLVE_QUESTIONS_HINT}; replace each [NEEDS CLARIFICATION] "
        f"with the answer; save with spec_update, then spec_submit spec={subject} "
        "again."
    )
    return lines


def _blocked_hint(details: Mapping[str, Any], action: str, subject: str):
    blockers = _keys(details.get("blocked_by"))
    lines = [f"Blocked by: {', '.join(blockers)}"] if blockers else []
    lines.append(
        "Next: finish or cancel the blocking task first, or call task_next "
        "for a ready task."
    )
    return lines


def _invalid_refs_hint(details: Mapping[str, Any], action: str, subject: str):
    parts = []
    for label in ("unknown", "deprecated", "valid"):
        values = details.get(label)
        if values:
            parts.append(f"{label}: {', '.join(str(v) for v in values)}")
    lines = [" · ".join(parts)] if parts else []
    # Bulk only: per-item problems (index in the batch, temp_id).
    for item in details.get("items") or []:
        if not isinstance(item, Mapping):
            continue
        problems = [
            f"{label} {', '.join(str(v) for v in item.get(label) or [])}"
            for label in ("unknown", "deprecated")
            if item.get(label)
        ]
        lines.append(
            f"item {item.get('index')} ({item.get('temp_id') or '-'}): "
            + "; ".join(problems)
        )
    lines.append("Next: use active anchors only (see specs.spec_anchors).")
    return lines


def _cycle_hint(details: Mapping[str, Any], action: str, subject: str):
    path = details.get("path")
    lines = [f"Cycle: {' → '.join(str(p) for p in path)}"] if path else []
    lines.append("Next: remove one of the dependencies in the cycle.")
    return lines


def _bulk_hint(details: Mapping[str, Any], action: str, subject: str):
    lines = []
    for item in details.get("items") or []:
        if not isinstance(item, Mapping):
            continue
        if item.get("index") == -1:  # batch-level problem (0 or > 50 items)
            lines.append(f"batch: {item.get('reason')}")
        else:
            lines.append(
                f"item {item.get('index')} ({item.get('temp_id') or '-'}): "
                f"{item.get('reason')}"
            )
    lines.append("Next: fix those items (batches of 1-50 tasks) and retry.")
    return lines


def _read_only_task_hint(details: Mapping[str, Any], action: str, subject: str):
    fields = details.get("allowed_fields") or ["branch_name", "pr_url"]
    status = details.get("status")
    where = f" ({status})" if status else ""
    lines = [f"{subject} is read-only{where}: only {', '.join(fields)} can change."]
    rejected = details.get("rejected_fields")
    if rejected:
        lines.append(f"Rejected: {', '.join(str(f) for f in rejected)}.")
    lines.append("Next: run task_reopen to edit other fields.")
    return lines


def _spec_read_only_hint(details: Mapping[str, Any], action: str, subject: str):
    # Raised by spec_update on a done/cancelled spec and by task_reopen when the
    # task's spec is cancelled (details: {status, allowed_actions: ["reopen"]}).
    status = details.get("status") or "done/cancelled"
    if action.startswith("task_"):
        return [
            f"The spec of {subject} is {status}.",
            "Next: specs.spec_reopen on the spec first, then retry.",
        ]
    return [f"{subject} is read-only ({status}). Next: run specs.spec_reopen first."]


def _not_accepting_tasks_hint(details: Mapping[str, Any], action: str, subject: str):
    status = details.get("status") or "done/cancelled"
    return [
        f"The spec is {status} and accepts no new tasks.",
        "Next: specs.spec_reopen (a done spec goes back to in_progress), then "
        "create the tasks.",
    ]


def _not_startable_hint(details: Mapping[str, Any], action: str, subject: str):
    spec_key = details.get("spec_key") or "the spec"
    status = details.get("spec_status")
    where = f" is {status}" if status else " is not approved"
    return [
        f"{spec_key}{where}: tasks start only when the spec is approved or "
        "in_progress.",
        "Next: ask the user to approve it (specs.spec_approve).",
    ]


def _cross_project_hint(details: Mapping[str, Any], action: str, subject: str):
    source = details.get("spec_key") or details.get("task_key") or "a new task"
    target = details.get("depends_on_key")
    lines = [f"{source} cannot depend on {target}."] if target else []
    lines.append("Dependencies must stay inside the same project.")
    return lines


def _archived_app_hint(details: Mapping[str, Any], action: str, subject: str):
    names = details.get("names") or details.get("app_ids") or []
    lines = [f"Archived: {', '.join(str(n) for n in names)}."] if names else []
    lines.append("Next: unarchive it (projects.app_unarchive) or pick another app.")
    return lines


def _team_member_hint(details: Mapping[str, Any], action: str, subject: str):
    users = details.get("user_ids") or []
    lines = [f"Not members: {', '.join(str(u) for u in users)}."] if users else []
    lines.append("Next: pick a member of the project's team (team tool, team_members).")
    return lines


def _team_selection_hint(details: Mapping[str, Any], action: str, subject: str):
    if action != "project_create":
        # Project-entity calls follow the project's team and send none, so the
        # API asking for one means it still enforces a team selection.
        return [
            "The API still requires a team selection for this call; project, "
            "epic, spec and task calls should follow the project's team. The API "
            "is probably not updated yet.",
            "Next: contact an admin.",
        ]
    teams = details.get("teams")
    teams = teams if isinstance(teams, list) else []
    lines: List[str] = []
    choices = format_team_choices(teams)
    if choices:
        lines.append("Your teams:\n" + "\n".join(choices))
    example = next(
        (str(t["name"]) for t in teams if isinstance(t, Mapping) and t.get("name")),
        None,
    )
    example_str = f' (e.g. team_query="{example}")' if example else ""
    lines.append(
        'Next: set a default team with team.team_set_default team_query="<name>"'
        f"{example_str}, or pass team_id on this call."
    )
    return lines


def _duplicate_anchor_hint(details: Mapping[str, Any], action: str, subject: str):
    anchors = details.get("anchors") or []
    lines = [f"Duplicated: {', '.join(str(a) for a in anchors)}."] if anchors else []
    lines.append(
        "Next: each anchor id must appear once; never renumber, use a new number."
    )
    return lines


def _version_conflict_hint(details: Mapping[str, Any], action: str, subject: str):
    current = details.get("current_version")
    lines = [f"Current version: v{current}."] if current else []
    lines.append(f"Next: re-read {subject} with spec_get and retry.")
    return lines


def _validation_hint(details: Mapping[str, Any], action: str, subject: str):
    lines = []
    for item in details.get("fields") or []:
        if not isinstance(item, Mapping):
            continue
        messages = [str(m) for m in item.get("messages") or [] if m]
        if not messages:
            messages = [str(c) for c in item.get("constraints") or [] if c]
        lines.append(f"{item.get('field') or '?'}: {'; '.join(messages) or 'invalid'}")
    lines.append("Next: fix those fields and retry.")
    return lines


def _missing_permission_hint(details: Mapping[str, Any], action: str, subject: str):
    required = [str(r) for r in details.get("required") or [] if r]
    lines = []
    if required:
        which = (
            f"one of {', '.join(required)}"
            if details.get("mode") == "any" and len(required) > 1
            else ", ".join(required)
        )
        lines.append(f"Missing permission: {which}.")
    if action == "project_create":
        lines.append(
            "Next: ask a team admin to grant it, or pass the team_id of a team "
            "where you have it (or set it with team_set_default)."
        )
    else:
        # The team follows the project: only its team's admin can help.
        lines.append("Next: ask an admin of the project's team to grant it.")
    return lines


def _forbidden_team_hint(details: Mapping[str, Any], action: str, subject: str):
    raw = details.get("required") or "projects:manage"
    required = ", ".join(map(str, raw)) if isinstance(raw, list) else str(raw)
    team = details.get("team_id")
    where = f" (team {team})" if team else ""
    return [
        f"{subject} belongs to another team{where}; operating on other teams "
        f"needs {required}.",
        f"Next: ask an admin for {required}, or to add you to that team.",
    ]


_HINTS: Dict[str, Hint] = {
    "VALIDATION_FAILED": _validation_hint,
    "MISSING_PERMISSION": _missing_permission_hint,
    "FORBIDDEN_TEAM": _forbidden_team_hint,
    "COMMENT_NOT_FOUND": _const(
        "Next: list the comments again; it may have been deleted."
    ),
    "COMMENT_NOT_AUTHOR": _const(
        "Only the author can edit or delete a comment. Next: add a new comment "
        "instead."
    ),
    "PROJECT_KEY_TAKEN": _const(
        "Next: pick another 2-10 char uppercase key (keys are unique per tenant)."
    ),
    "PROJECT_NAME_TAKEN": _const("Next: pick another project name."),
    "PROJECT_APP_NAME_TAKEN": _const(
        "Next: use app_update on the existing app (it may be archived: "
        "app_list include_archived=true)."
    ),
    "PROJECT_APP_ARCHIVED": _archived_app_hint,
    "PROJECT_ARCHIVED": _const(
        "The project is archived and read-only. Next: ask the user to unarchive "
        "it in the web app."
    ),
    "EPIC_INVALID_TRANSITION": _transition("epic", EPIC_ALLOWED_ACTIONS),
    "EPIC_CANCELLED": _const(
        "Next: reactivate the epic (epics.epic_reopen) or use another epic."
    ),
    "SPEC_EMPTY_CONTENT": _const(
        "Next: write the content with spec_update, then spec_submit."
    ),
    "SPEC_HAS_OPEN_ITEMS": _open_items_hint,
    "SPEC_INVALID_TRANSITION": _transition("spec", SPEC_ALLOWED_ACTIONS),
    "SPEC_APPROVAL_NOT_FOUND": _const(
        "You have no approval on {subject} to remove; spec_remove_approval only "
        "removes your own approval."
    ),
    "SPEC_ALREADY_APPROVED": _const(
        "Nothing to do: your approval on the current version is recorded."
    ),
    "SPEC_VERSION_CONFLICT": _version_conflict_hint,
    "SPEC_READ_ONLY": _spec_read_only_hint,
    "SPEC_CHANGE_NOTE_REQUIRED": _const(
        "{subject} is in_progress: editing title/content is an amendment and "
        "requires change_note (what changed and why). It will not need "
        "re-approval.",
        "Next: retry specs.spec_update spec={subject} with the same changes plus "
        'change_note="<what changed and why>".',
    ),
    "SPEC_NOT_ACCEPTING_TASKS": _not_accepting_tasks_hint,
    "SPEC_DUPLICATE_ANCHOR": _duplicate_anchor_hint,
    "TASK_SPEC_NOT_STARTABLE": _not_startable_hint,
    "TASK_BLOCKED": _blocked_hint,
    "TASK_INVALID_REFS": _invalid_refs_hint,
    "TASK_INVALID_TRANSITION": _transition(
        "task", TASK_ALLOWED_ACTIONS, TASK_NEXT_ACTION
    ),
    "TASK_READ_ONLY": _read_only_task_hint,
    "DEPENDENCY_CYCLE": _cycle_hint,
    "DEPENDENCY_CROSS_PROJECT": _cross_project_hint,
    "BULK_INVALID": _bulk_hint,
    "USER_NOT_TEAM_MEMBER": _team_member_hint,
    "TEAM_SELECTION_REQUIRED": _team_selection_hint,
    "PROJECT_NOT_FOUND": _const("Next: check the key with projects.project_list."),
    "PROJECT_APP_NOT_FOUND": _const(
        "Next: check the name with projects.app_list include_archived=true."
    ),
    "EPIC_NOT_FOUND": _const("Next: check the key with epics.epic_list."),
    "SPEC_NOT_FOUND": _const("Next: check the key with specs.spec_list."),
    "SPEC_VERSION_NOT_FOUND": _const("Next: list versions with specs.spec_versions."),
    "TASK_NOT_FOUND": _const("Next: check the key with tasks.task_list."),
}


_WORD = re.compile(r"[A-Za-z0-9_]+(?:[-.][A-Za-z0-9_]+)*")
_LABEL = re.compile(r"^[A-Za-z][\w ]{0,30}:\s*")


def _words(value: str) -> List[str]:
    return [word.lower() for word in _WORD.findall(value)]


def _redundant(part: str, message: str) -> bool:
    """True when every word of ``part`` (a details line or a `` · `` segment,
    minus its ``label:``) already appears in the API message."""
    words = _words(_LABEL.sub("", part))
    known = set(_words(message))
    return bool(words) and all(word in known for word in words)


def _dedupe(lines: List[str], message: str) -> List[str]:
    """Drop details already present in the API message; ``Next:`` lines stay."""
    kept: List[str] = []
    for line in lines:
        if line.startswith("Next:"):
            kept.append(line)
            continue
        parts = [p for p in line.split(SEP) if not _redundant(p, message)]
        if parts:
            kept.append(SEP.join(parts))
    return kept


SEP = " · "
# Codes whose detail lines stay even when the API message repeats their words
# (VALIDATION_FAILED: the message joins the messages but loses the field paths;
# TEAM_SELECTION_REQUIRED: the team list must always be shown).
_KEEP_DETAILS = frozenset({"VALIDATION_FAILED", "TEAM_SELECTION_REQUIRED"})


def explain_projects_error(
    exc: AllyeApiError,
    *,
    action: str,
    subject: Optional[str] = None,
    teams: Optional[List[Any]] = None,
) -> str:
    """Return ``Error (CODE): <api message>`` plus details and a hint."""
    if exc.code == PLAN_LIMIT_CODE:
        return explain_plan_limit(exc.api_message)
    message = clean_api_message(exc)
    code = exc.code
    header = f"Error ({code}): {message}" if code else f"Error: {message}"
    hint = _HINTS.get(code or "")
    if hint is None:
        return header
    details: Mapping[str, Any] = getattr(exc, "details", None) or {}
    if code == "TEAM_SELECTION_REQUIRED" and not details.get("teams") and teams:
        # The API omits the list in some variants; fall back to the session's.
        details = {**details, "teams": teams}
    lines = hint(details, action, subject or "this item")
    if code not in _KEEP_DETAILS:
        lines = _dedupe(lines, message)
    return "\n".join([header, *lines])


def error_text(message: str) -> ToolResponse:
    return {"content": [{"type": "text", "text": message}], "isError": True}


__all__ = [
    "EPIC_ALLOWED_ACTIONS",
    "RESOLVE_QUESTIONS_HINT",
    "SPEC_ALLOWED_ACTIONS",
    "TASK_ALLOWED_ACTIONS",
    "clean_api_message",
    "error_text",
    "explain_projects_error",
]
