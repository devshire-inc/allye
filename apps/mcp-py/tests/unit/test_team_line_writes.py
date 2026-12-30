"""ALY-16 [AC-18] / [BR-10] / [D-19]: one team line on every successful write.

The write actions are derived from each tool's own action list, minus a
declared read set, minus the writes that send no team and minus the [D-19]
exclusions. A new action that is not classified here fails
``test_every_action_is_classified``, so no write can escape the table.
"""

from __future__ import annotations

import re
from typing import (
    Any,
    Dict,
    FrozenSet,
    Iterable,
    List,
    Mapping,
    Optional,
    Tuple,
    get_args,
)
from unittest.mock import MagicMock

import pytest

from allye_mcp.application.tools.api_catalog import ApiCatalogAction, ApiCatalogTool
from allye_mcp.application.tools.epics import EpicsTool
from allye_mcp.application.tools.intelligence import (
    IntelligenceAction,
    IntelligenceTool,
)
from allye_mcp.application.tools.library_skills import (
    LibrarySkillAction,
    LibrarySkillsTool,
)
from allye_mcp.application.tools.productivity import ProductivityTool, TodoAction
from allye_mcp.application.tools.projects import ProjectsTool
from allye_mcp.application.tools.skills import SkillsAction, SkillsTool
from allye_mcp.application.tools.specs import SpecsTool
from allye_mcp.application.tools.tasks import TasksTool
from allye_mcp.infrastructure.allye_api.client import AllyeApiClient
from tests.projects_fixtures import fixture

TEAM_LINE = re.compile(r"^Team: .+ \[[A-Z0-9]+\] \([0-9a-f-]{36}\)$", re.MULTILINE)

# The team every project-entity fixture carries (origin/develop shape).
API_TEAM = {
    "id": "11111111-1111-1111-1111-111111111111",
    "name": "Development",
    "prefix": "TEMA",
}
# The caller's default team: what team-scoped writes send.
DEFAULT_TEAM = {
    "id": "bbbbbbbb-0000-0000-0000-00000000000b",
    "name": "ShopApp",
    "prefix": "SHOP",
}
API_LINE = "Team: Development [TEMA] (11111111-1111-1111-1111-111111111111)"
DEFAULT_LINE = "Team: ShopApp [SHOP] (bbbbbbbb-0000-0000-0000-00000000000b)"

_U1 = "11111111-1111-1111-1111-111111111111"
_U2 = "22222222-2222-2222-2222-222222222222"

# A generic successful payload for team-scoped writes (no ``team`` on it).
_GENERIC: Dict[str, Any] = {
    "id": _U1,
    "title": "Title",
    "name": "Name",
    "status": "ok",
    "action": "created",
    "memoryId": "m-1",
    "results": [{"memoryId": "m-1", "action": "moved", "reason": "approved"}],
}
_PROJECT_RESPONSES = {
    "create_project": "project",
    "update_project": "project",
    "create_project_app": "app",
    "update_project_app": "app",
    "archive_project_app": "app",
    "unarchive_project_app": "app",
    "create_epic": "epic",
    "update_epic": "epic",
    "cancel_epic": "epic_cancel",
    "reopen_epic": "epic",
    "create_spec": "spec",
    "update_spec": "spec",
    "transition_spec": "spec_transition",
    "add_spec_dependency": "spec_dependencies",
    "remove_spec_dependency": "spec_dependencies",
    "create_task": "task",
    "update_task": "task",
    "transition_task": "task_transition",
    "bulk_create_tasks": "bulk_result",
    "add_task_dependency": "task",
    "remove_task_dependency": "task",
}


def _api() -> MagicMock:
    api = MagicMock()
    for name in dir(AllyeApiClient):
        if not name.startswith("_"):
            getattr(api, name).return_value = dict(_GENERIC)
    for name, fixture_name in _PROJECT_RESPONSES.items():
        getattr(api, name).return_value = fixture(fixture_name)
    api.fork_personal_skill.return_value = {
        **_GENERIC,
        "sourceRelease": {"id": _U2, "version": "1.0.0", "contentDigest": "a" * 64},
        "forkedFrom": {"id": _U1},
        "owner": {"type": "personal", "id": _U2},
        "lifecycle_status": "draft",
        "scope": "personal",
        "version": "1.0.0",
    }
    # Library writes return the skill: team-scoped, in the default team.
    team_skill = {**_GENERIC, "scope": "team", "team_id": DEFAULT_TEAM["id"]}
    for name in ("update_skill", "trash_skill", "restore_skill_revision"):
        getattr(api, name).return_value = dict(team_skill)
    api.get_default_team.return_value = DEFAULT_TEAM
    return api


def _actions(tool: Any, literal: Any = None) -> FrozenSet[str]:
    if literal is not None:
        return frozenset(get_args(literal))
    return frozenset(tool.request_models)


Variant = Tuple[str, Dict[str, Any], Dict[str, Any]]  # action, args, responses


class _Spec:
    """How one tool is classified.

    - ``reads``: no team line expected.
    - ``writes``: action → args of a write that shows exactly one line.
    - ``no_team``: writes that send no team ([D-21]): no line.
    - ``excluded``: [D-19] writes whose API response has no team: no line and
      no extra request; ``excluded_variants`` are the same for one form of
      an action that is otherwise a write (case id → action, args).
    - ``unconfirmed``: writes whose landing team cannot be confirmed
      ([D-21]): no line (case id → action, args, API responses).
    """

    def __init__(
        self,
        tool: Any,
        actions: Iterable[str],
        *,
        reads: Iterable[str] = (),
        no_team: Optional[Mapping[str, Dict[str, Any]]] = None,
        excluded: Optional[Mapping[str, Dict[str, Any]]] = None,
        excluded_variants: Optional[Mapping[str, Tuple[str, Dict[str, Any]]]] = None,
        unconfirmed: Optional[Mapping[str, Variant]] = None,
        writes: Mapping[str, Dict[str, Any]],
        line: str,
    ) -> None:
        self.tool = tool
        self.actions = frozenset(actions)
        self.reads = frozenset(reads)
        self.no_team = dict(no_team or {})
        self.excluded = dict(excluded or {})
        self.excluded_variants = dict(excluded_variants or {})
        self.unconfirmed = dict(unconfirmed or {})
        self.writes = dict(writes)
        self.line = line


_SKILL_WRITE_ARGS: Dict[str, Any] = dict(
    skill_id=_U1,
    skill_name="X",
    skill_content="X",
    skill_scope="team",
    skill_category="other",
    subject_id=_U2,
    lifecycle_reason="why",
    release_id=_U2,
    revision_id=_U2,
    distribution_id=_U2,
    distribution_runtime="codex",
    runtime_version="1.0.0",
    target="workspace:/repo",
    base_release_id=_U1,
    observed_hash="a" * 64,
    idempotency_key="k",
    target_release_id=_U2,
    rollback_reason="r",
    failure_code="X",
    failure_message="m",
    submission_id=_U2,
    submission_tenant_id=_U1,
    decision_comment="ok",
    review_decision="approve",
    review_reason="r",
    release_version="1.0.0",
    release_changelog="c",
    allow_experimental=False,
    verified_at="2026-01-01T00:00:00Z",
    distribution_ids=[_U2],
)
_SKILL_WRITES = (
    "skill_create",
    "skill_grant",
    "skill_revoke_grant",
    "skill_update",
    "skill_archive",
    "skill_revoke",
    "skill_delete",
    "skill_fork",
    "skill_create_revision",
    "skill_release_create",
    "skill_release_publish",
    "skill_release_deprecate",
    "skill_release_revoke",
    "skill_distribution_export",
    "skill_distribution_request",
    "skill_distribution_remove",
    "skill_distribution_update",
    "skill_distribution_rollback",
    "skill_distribution_complete",
    "skill_distribution_fail",
    "skill_submit_revision",
    "skill_submit_for_review",
    "skill_approve_submission",
    "skill_reject_submission",
    "skill_review_revision",
    "skill_reopen_revision",
)

# Skill writes that cannot run without skill_scope.
_SCOPE_REQUIRED = {"skill_create", "skill_fork", "skill_submit_for_review"}

SPECS: Dict[str, _Spec] = {
    "projects": _Spec(
        ProjectsTool,
        _actions(ProjectsTool),
        reads={
            "project_list",
            "project_get",
            "project_overview",
            "app_list",
            "project_resolve",
        },
        excluded={
            "app_create": {"project": "ALY", "name": "allye-api"},
            "app_update": {"project": "ALY", "app": "allye-api", "name": "api"},
            "app_archive": {"project": "ALY", "app": "allye-api"},
            "app_unarchive": {"project": "ALY", "app": "allye-api"},
        },
        writes={
            "project_create": {"name": "Allye", "key": "ALY"},
            "project_update": {"project": "ALY", "name": "Allye"},
        },
        line=API_LINE,
    ),
    "epics": _Spec(
        EpicsTool,
        _actions(EpicsTool),
        reads={"epic_list", "epic_get"},
        writes={
            "epic_create": {"project": "ALY", "title": "Results"},
            "epic_update": {"epic": "ALY-3", "title": "Results"},
            "epic_cancel": {"epic": "ALY-3"},
            "epic_reopen": {"epic": "ALY-3"},
        },
        line=API_LINE,
    ),
    "specs": _Spec(
        SpecsTool,
        _actions(SpecsTool),
        reads={
            "spec_list",
            "spec_get",
            "spec_context",
            "spec_versions",
            "spec_diff",
            "spec_anchors",
            "spec_coverage",
            "spec_stale",
            # Validates a draft without persisting it: a read, no team line.
            "spec_validate",
        },
        excluded={
            "spec_dependency_add": {"spec": "ALY-7", "depends_on": "ALY-5"},
            "spec_dependency_remove": {"spec": "ALY-7", "depends_on": "ALY-5"},
        },
        writes={
            "spec_create": {"project": "ALY", "title": "S", "type": "functional"},
            "spec_update": {"spec": "ALY-7", "priority": "high"},
            "spec_submit": {"spec": "ALY-7"},
            "spec_back_to_draft": {"spec": "ALY-7"},
            "spec_approve": {"spec": "ALY-7", "user_requested": True},
            "spec_remove_approval": {"spec": "ALY-7"},
            "spec_cancel": {"spec": "ALY-7"},
            "spec_reopen": {"spec": "ALY-7"},
        },
        line=API_LINE,
    ),
    "tasks": _Spec(
        TasksTool,
        _actions(TasksTool),
        reads={"task_list", "task_mine", "task_get", "task_next"},
        excluded_variants={
            "task_update@dependencies-only": (
                "task_update",
                {"task": "ALY-7.3", "add_depends_on": ["ALY-7.2"]},
            ),
        },
        writes={
            "task_create": {"spec": "ALY-7", "title": "Do it", "refs": ["AC-01"]},
            "task_update": {"task": "ALY-7.3", "notes": "n"},
            "task_bulk_create": {
                "spec": "ALY-7",
                "tasks": [{"temp_id": "t1", "title": "Do it"}],
            },
            "task_start": {"task": "ALY-7.3"},
            "task_stop": {"task": "ALY-7.3"},
            "task_submit": {"task": "ALY-7.3", "branch_name": "b"},
            "task_request_changes": {"task": "ALY-7.3"},
            "task_complete": {"task": "ALY-7.3"},
            "task_cancel": {"task": "ALY-7.3"},
            "task_reopen": {"task": "ALY-7.3"},
        },
        line=API_LINE,
    ),
    "intelligence": _Spec(
        IntelligenceTool,
        _actions(None, IntelligenceAction),
        reads={
            "memory_search",
            "memory_graph",
            "memory_relations",
            "memory_relocation_candidates",
            "memory_preferences",
            "memory_get",
            "memory_list",
        },
        writes={
            "memory_save": {"title": "T", "content": "C", "tags": ["t"]},
            "memory_relocation_dismiss": {},
        },
        unconfirmed={
            # Each relocation lands in its own team: none to confirm.
            "memory_relocation_apply": (
                "memory_relocation_apply",
                {"relocations": [{"memoryId": "m-1", "sector": "knowledge"}]},
                {},
            ),
        },
        line=DEFAULT_LINE,
    ),
    "productivity": _Spec(
        ProductivityTool,
        _actions(None, TodoAction),
        reads={
            "todo_list",
            "todo_get",
            "todo_stats",
            "todo_search",
            "todo_overdue",
            "todo_upcoming",
            "todo_categories",
            "todo_tags",
            "todo_help",
            "todo_buckets",
        },
        writes={},
        # Todos are personal (ALY-146): no team is sent, so no team line.
        no_team={
            "todo_create": {"title": "T", "content": "C"},
            "todo_update": {"id": _U1, "title": "T"},
            "todo_delete": {"id": _U1},
            "todo_move": {"id": _U1, "before_id": _U2},
            "todo_checklist_add": {"id": _U1, "text": "step"},
            "todo_checklist_update": {"id": _U1, "item_id": _U2, "done": True},
            "todo_checklist_remove": {"id": _U1, "item_id": _U2},
        },
        line=DEFAULT_LINE,
    ),
    "api_catalog": _Spec(
        ApiCatalogTool,
        _actions(None, ApiCatalogAction),
        reads={"api_catalog_search", "api_catalog_list", "api_catalog_get"},
        writes={},
        line=DEFAULT_LINE,
    ),
    "library_skills": _Spec(
        LibrarySkillsTool,
        _actions(None, LibrarySkillAction),
        reads={"skill_list", "skill_get", "skill_list_revisions"},
        no_team={
            "skill_create": {"name": "N", "content": "C", "scope": "personal"},
            "skill_create@organization": {
                "name": "N",
                "content": "C",
                "scope": "organization",
            },
        },
        writes={
            "skill_create": {"name": "N", "content": "C", "scope": "team"},
            "skill_update": {"skill_id": _U1, "name": "N"},
            "skill_delete": {"skill_id": _U1},
            "skill_restore_revision": {"skill_id": _U1, "revision_id": _U2},
        },
        unconfirmed={
            # [D-21]: the response carries neither the skill's team nor its
            # scope, so the landing team cannot be confirmed.
            f"{action}@no-team-in-response": (action, args, {method: dict(_GENERIC)})
            for action, args, method in (
                ("skill_update", {"skill_id": _U1, "name": "N"}, "update_skill"),
                ("skill_delete", {"skill_id": _U1}, "trash_skill"),
                (
                    "skill_restore_revision",
                    {"skill_id": _U1, "revision_id": _U2},
                    "restore_skill_revision",
                ),
            )
        },
        line=DEFAULT_LINE,
    ),
    "skills": _Spec(
        SkillsTool,
        _actions(None, SkillsAction),
        reads={
            "skill_list",
            "skill_resolve",
            "skill_get",
            "skill_list_grants",
            "skill_get_lifecycle",
            "skill_export",
            "skill_export_merged",
            "skill_release_list",
            "skill_release_get",
            "skill_compatibility",
            "skill_artifact_compatibility",
            "skill_list_revisions",
            "skill_get_submission",
            "skill_get_submission_decision",
            # [D-20]: POST routes that carry a team but change nothing.
            "skill_validate",
            "skill_distribution_results",
        },
        no_team={
            "skill_create": {**_SKILL_WRITE_ARGS, "skill_scope": "personal"},
            "skill_fork": {**_SKILL_WRITE_ARGS, "skill_scope": "organization"},
            "skill_fork_personal": {
                "skill_id": _U1,
                "source_release_id": _U2,
            },
            "skill_import_github": {"repo_url": "https://github.com/o/r"},
            "skill_import_personal": {"repo_url": "https://github.com/o/r"},
            "skill_import_personal_file": {},
        },
        unconfirmed={
            # The written skill is not team-scoped: no team to show.
            "skill_update@organization": (
                "skill_update",
                dict(_SKILL_WRITE_ARGS),
                {"update_skill": {**_GENERIC, "scope": "organization"}},
            ),
            # [D-21]: no skill_scope=team in the payload and neither team nor
            # scope in the response: the landing team cannot be confirmed.
            **{
                f"{action}@scope-unknown": (
                    action,
                    {k: v for k, v in _SKILL_WRITE_ARGS.items() if k != "skill_scope"},
                    {"update_skill": dict(_GENERIC)},
                )
                for action in _SKILL_WRITES
                if action not in _SCOPE_REQUIRED
            },
        },
        writes={action: dict(_SKILL_WRITE_ARGS) for action in _SKILL_WRITES},
        line=DEFAULT_LINE,
    ),
}


def _action(case: str) -> str:
    return case.split("@", 1)[0]


def _cases(kind: str) -> List[Tuple[str, str, Dict[str, Any]]]:
    return [
        (tool, action, args)
        for tool, spec in SPECS.items()
        for action, args in getattr(spec, kind).items()
    ]


def _variant_cases(kind: str) -> List[Any]:
    return [
        pytest.param(tool, *variant, id=f"{tool}-{case}")
        for tool, spec in SPECS.items()
        for case, variant in getattr(spec, kind).items()
    ]


async def _run(
    make_context,
    tool_name: str,
    action: str,
    args: Dict[str, Any],
    api: Any = None,
    user_teams: Optional[List[Dict[str, Any]]] = None,
):
    api = api or _api()
    ctx = make_context(api, user_teams=user_teams)
    tool = SPECS[tool_name].tool(ctx)
    result = await tool.execute({"action": _action(action), **args}, ctx)
    assert not result.get("isError"), result
    return api, result["content"][0]["text"]


@pytest.mark.parametrize("tool_name", sorted(SPECS))
def test_every_action_is_classified(tool_name):
    spec = SPECS[tool_name]
    # A variant ("action@form") of a team-line write is listed in its own
    # table; an action listed only there is not a team-line write.
    no_team = {_action(case) for case in spec.no_team}
    unconfirmed = {variant[0] for variant in spec.unconfirmed.values()}
    variants = {variant[0] for variant in spec.excluded_variants.values()}
    others = (no_team | unconfirmed) - set(spec.writes)
    writes = spec.actions - spec.reads - set(spec.excluded) - others
    assert writes == set(spec.writes)
    assert variants <= set(spec.writes)
    classified = set(spec.writes) | others | spec.reads | set(spec.excluded)
    assert classified == set(spec.actions)
    assert not set(spec.writes) & (spec.reads | set(spec.excluded))


@pytest.mark.parametrize("tool_name,action,args", _cases("writes"))
async def test_write_shows_exactly_one_team_line(make_context, tool_name, action, args):
    api, output = await _run(make_context, tool_name, action, args)
    assert TEAM_LINE.findall(output) == [SPECS[tool_name].line], output
    if SPECS[tool_name].line == API_LINE and action != "project_create":
        # Project-entity writes take the team from the API response:
        # no default-team read ([NFR-01]).
        api.get_default_team.assert_not_called()


@pytest.mark.parametrize(
    "tool_name,action,args",
    _cases("excluded") + _variant_cases("excluded_variants"),
)
async def test_d19_exclusions_show_no_team_line_and_make_no_extra_request(
    make_context, tool_name, action, args
):
    api, output = await _run(make_context, tool_name, action, args)
    assert TEAM_LINE.findall(output) == []
    assert not [line for line in output.splitlines() if line.startswith("Team:")]
    reads = [c for c in api.method_calls if c[0].startswith(("get_", "list_"))]
    assert reads == []


@pytest.mark.parametrize("tool_name,action,args", _cases("no_team"))
async def test_writes_that_send_no_team_show_no_team_line(
    make_context, tool_name, action, args
):
    api, output = await _run(make_context, tool_name, action, args)
    assert TEAM_LINE.findall(output) == []
    api.get_default_team.assert_not_called()


@pytest.mark.parametrize(
    "tool_name,action,args,responses", _variant_cases("unconfirmed")
)
async def test_writes_whose_landing_team_is_unconfirmed_show_no_team_line(
    make_context, tool_name, action, args, responses
):
    api = _api()
    for method, response in responses.items():
        getattr(api, method).return_value = response
    _, output = await _run(make_context, tool_name, action, args, api)
    assert not [line for line in output.splitlines() if line.startswith("Team:")]


_TEAM_A = {
    "id": "aaaaaaaa-0000-0000-0000-00000000000a",
    "name": "Alpha",
    "prefix": "ALP",
}


@pytest.mark.parametrize(
    "tool_name,action,args,method,response,line",
    [
        pytest.param(
            "skills",
            "skill_update",
            dict(_SKILL_WRITE_ARGS),
            "update_skill",
            {**_GENERIC, "scope": "team", "team": _TEAM_A},
            "Team: Alpha [ALP] (aaaaaaaa-0000-0000-0000-00000000000a)",
            id="skills-team",
        ),
        pytest.param(
            "library_skills",
            "skill_update",
            {"skill_id": _U1, "name": "N"},
            "update_skill",
            {**_GENERIC, "scope": "team", "team_id": _TEAM_A["id"]},
            f"Team: {_TEAM_A['id']}",
            id="library_skills-team_id",
        ),
    ],
)
async def test_entity_team_wins_over_the_team_sent(
    make_context, tool_name, action, args, method, response, line
):
    """[D-21]: a write to an existing entity names the team it landed in."""
    api = _api()
    getattr(api, method).return_value = response
    _, output = await _run(make_context, tool_name, action, args, api)
    assert [row for row in output.splitlines() if row.startswith("Team:")] == [line]


async def test_task_update_with_fields_and_dependencies_shows_one_line(make_context):
    _, output = await _run(
        make_context,
        "tasks",
        "task_update",
        {"task": "ALY-7.3", "notes": "n", "remove_depends_on": ["ALY-7.2"]},
    )
    assert TEAM_LINE.findall(output) == [API_LINE]


async def test_spec_update_with_apps_takes_the_team_from_the_patch(make_context):
    api = _api()
    # The read before the PATCH carries no team: the line comes from the PATCH.
    spec = fixture("spec")
    spec["data"].pop("team", None)
    spec["data"]["project"] = {"key": "ALY"}
    api.get_spec.return_value = spec
    api.list_project_apps.return_value = fixture("apps")
    _, output = await _run(
        make_context,
        "specs",
        "spec_update",
        {"spec": "ALY-7", "apps": ["allye-api"]},
        api,
    )
    assert TEAM_LINE.findall(output) == [API_LINE]
    assert api.update_spec.call_args.args[1]["app_ids"]


async def test_bulk_create_with_only_existing_tasks_uses_the_existing_team(
    make_context,
):
    api = _api()
    bulk = fixture("bulk_result")
    bulk["data"]["existing"] = bulk["data"]["created"]
    bulk["data"]["created"] = []
    api.bulk_create_tasks.return_value = bulk
    ctx = make_context(api)
    result = await TasksTool(ctx).execute(
        {
            "action": "task_bulk_create",
            "spec": "ALY-7",
            "tasks": [{"temp_id": "t1", "title": "Do it"}],
        },
        ctx,
    )
    assert TEAM_LINE.findall(result["content"][0]["text"]) == [API_LINE]


async def test_explicit_team_id_is_the_team_echoed(make_context):
    other = {
        "id": "aaaaaaaa-0000-0000-0000-00000000000a",
        "name": "Alpha",
        "prefix": "ALP",
    }
    api = _api()
    ctx = make_context(api, user_teams=[other, DEFAULT_TEAM])
    result = await ProductivityTool(ctx).execute(
        {"action": "todo_create", "title": "T", "content": "C", "team_id": other["id"]},
        ctx,
    )
    # Todos are personal: the explicit team_id is ignored, no Team line.
    assert TEAM_LINE.findall(result["content"][0]["text"]) == []
    assert api.create_todo_item.call_args.kwargs["team_id"] is None


async def test_skill_create_echoes_the_target_team_once(make_context):
    """skill_team_id is the team the skill is created in: its line, once,
    even when the API returns its own (prefix-less) team object."""
    target = {
        "id": "aaaaaaaa-0000-0000-0000-00000000000a",
        "name": "Alpha",
        "prefix": "ALP",
    }
    api = _api()
    api.create_skill.return_value = {**_GENERIC, "team": {"id": target["id"]}}
    ctx = make_context(api, user_teams=[target, DEFAULT_TEAM])
    result = await SkillsTool(ctx).execute(
        {
            "action": "skill_create",
            **_SKILL_WRITE_ARGS,
            "team_id": DEFAULT_TEAM["id"],
            "skill_team_id": target["id"],
        },
        ctx,
    )
    output = result["content"][0]["text"]
    assert [line for line in output.splitlines() if line.startswith("Team:")] == [
        "Team: Alpha [ALP] (aaaaaaaa-0000-0000-0000-00000000000a)"
    ]


async def test_failed_validation_on_a_write_shows_no_team_line(make_context):
    api = _api()
    ctx = make_context(api)
    result = await SkillsTool(ctx).execute(
        {"action": "skill_grant", "skill_id": _U1}, ctx
    )
    assert TEAM_LINE.findall(result["content"][0]["text"]) == []


async def test_a_plain_text_failure_on_a_skill_write_shows_no_team_line(
    make_context, monkeypatch
):
    """The line comes from the success branch, not from the text's prefix."""
    from allye_mcp.application.presenters import text
    from allye_mcp.application.tools import skills as skills_module
    from allye_mcp.infrastructure.allye_api.client import AllyeApiError

    monkeypatch.setattr(
        skills_module, "_retirement_response", lambda error: text("Retired.")
    )
    api = _api()
    api.fork_skill.side_effect = AllyeApiError("gone", status_code=410)
    ctx = make_context(api)
    result = await SkillsTool(ctx).execute(
        {"action": "skill_fork", **_SKILL_WRITE_ARGS}, ctx
    )
    assert result["content"][0]["text"] == "Retired."


# ---- ALY-16 round 2: content is never rewritten; partial teams filled ----

_MEMBERS = [_TEAM_A, DEFAULT_TEAM]


def _team_rows(output: str) -> List[str]:
    return [line for line in output.splitlines() if line.startswith("Team:")]


@pytest.mark.parametrize(
    "tool_name,action,args,method,response,content_line",
    [
        pytest.param(
            "library_skills",
            "skill_update",
            {"skill_id": _U1, "content": "x"},
            "update_skill",
            {
                **_GENERIC,
                "scope": "team",
                "team_id": DEFAULT_TEAM["id"],
                "content": "# Deploy\nTeam: platform owns this runbook\nStep 1",
            },
            "Team: platform owns this runbook",
            id="library_skills-skill_update",
        ),
    ],
)
async def test_content_with_a_team_line_stays_verbatim(
    make_context, tool_name, action, args, method, response, content_line
):
    api = _api()
    getattr(api, method).return_value = response
    _, output = await _run(make_context, tool_name, action, args, api)
    lines = output.splitlines()
    assert TEAM_LINE.findall(output) == [DEFAULT_LINE]
    assert lines[1] == DEFAULT_LINE
    expected = [DEFAULT_LINE] + ([content_line] if content_line else [])
    assert _team_rows(output) == expected


async def test_todo_create_with_a_team_line_in_content_prints_no_team_line(
    make_context,
):
    api = _api()
    api.create_todo_item.return_value = {**_GENERIC, "content": "Team: rules"}
    _, output = await _run(
        make_context,
        "productivity",
        "todo_create",
        {"title": "T", "content": "Team: rules"},
        api,
    )
    assert TEAM_LINE.findall(output) == []


async def test_content_cannot_spoof_the_echo_on_a_personal_write(make_context):
    spoof = "Team: Other [OTH] (cccccccc-0000-0000-0000-00000000000c)"
    api = _api()
    api.create_skill.return_value = {**_GENERIC, "scope": "personal", "content": spoof}
    _, output = await _run(
        make_context,
        "library_skills",
        "skill_create",
        {"name": "N", "content": spoof, "scope": "personal"},
        api,
    )
    header, _, content = output.partition("**Content:**")
    assert not _team_rows(header)
    assert _team_rows(content) == [spoof]
    assert DEFAULT_LINE not in output
    api.get_default_team.assert_not_called()


@pytest.mark.parametrize(
    "tool_name,action,args,method,response",
    [
        pytest.param(
            "skills",
            "skill_update",
            dict(_SKILL_WRITE_ARGS),
            "update_skill",
            {
                **_GENERIC,
                "scope": "team",
                "team": {"id": _TEAM_A["id"], "name": "Alpha"},
            },
            id="skills-team-without-prefix",
        ),
        pytest.param(
            "library_skills",
            "skill_update",
            {"skill_id": _U1, "name": "N"},
            "update_skill",
            {**_GENERIC, "scope": "team", "team_id": _TEAM_A["id"]},
            id="library_skills-team_id-only",
        ),
    ],
)
async def test_partial_landing_team_is_filled_from_memberships(
    make_context, tool_name, action, args, method, response
):
    api = _api()
    getattr(api, method).return_value = response
    _, output = await _run(
        make_context, tool_name, action, args, api, user_teams=_MEMBERS
    )
    assert _team_rows(output) == [
        "Team: Alpha [ALP] (aaaaaaaa-0000-0000-0000-00000000000a)"
    ]
    api.get_profile.assert_not_called()
