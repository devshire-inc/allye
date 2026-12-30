"""Projects MCP surface: registration, action contract, schema budget."""

from __future__ import annotations

import json
from unittest.mock import MagicMock

import pytest

from allye_mcp.application.prompts import build_prompts
from allye_mcp.application.tool_registry import build_default_registry
from allye_mcp.application.tools import build_tools
from allye_mcp.interface.mcp_server import SimpleMcpServer

# Design §9 (incl. epic_reopen, app_archive, app_unarchive).
DESIGN_ACTIONS = {
    "projects": [
        "project_list",
        "project_get",
        "project_create",
        "project_update",
        "project_overview",
        "app_list",
        "app_create",
        "app_update",
        "app_archive",
        "app_unarchive",
        "project_resolve",
    ],
    "epics": [
        "epic_list",
        "epic_get",
        "epic_create",
        "epic_update",
        "epic_cancel",
        "epic_reopen",
    ],
    "specs": [
        "spec_list",
        "spec_get",
        "spec_context",
        "spec_create",
        "spec_validate",
        "spec_update",
        "spec_submit",
        "spec_back_to_draft",
        "spec_approve",
        "spec_remove_approval",
        "spec_cancel",
        "spec_reopen",
        "spec_versions",
        "spec_diff",
        "spec_anchors",
        "spec_coverage",
        "spec_dependency_add",
        "spec_dependency_remove",
        "spec_stale",
    ],
    "tasks": [
        "task_list",
        "task_mine",
        "task_get",
        "task_create",
        "task_update",
        "task_bulk_create",
        "task_start",
        "task_stop",
        "task_submit",
        "task_request_changes",
        "task_complete",
        "task_cancel",
        "task_reopen",
        "task_next",
    ],
}
# Schema budget (ALY-27 D-05): each Projects tool's serialized schema must stay
# within BASE_BYTES + PER_ACTION_BYTES * len(tool.actions), so a new action with
# an ordinary request branch needs no constant change; a tool that bloats fails.
# - BASE_BYTES: the largest fixed header (name, description, inputSchema with an
#   empty oneOf) across the four tools.
# - PER_ACTION_BYTES: the largest per-tool average of (size - header) / actions,
#   plus 10%, rounded up.
# Baseline measured at commit b9ac44a on 2026-10-06
# (tool: size bytes / actions / header / branches):
#   projects  7_288 / 11 / 1_395 /  5_893
#   epics     4_850 /  6 / 1_144 /  3_706
#   specs    17_117 / 19 / 2_870 / 14_247
#   tasks    16_356 / 14 / 2_540 / 13_816  (986.9 per action, the largest)
# -> BASE_BYTES 2_870; PER_ACTION_BYTES ceil(986.86 * 1.1) = 1_086.
# Re-measure (prints name, size, actions, header):
#   .venv/bin/python -c "import json; from unittest.mock import MagicMock; \
#   from allye_mcp.application.tools import build_tools; \
#   n = lambda s: len(json.dumps(s, ensure_ascii=False).encode()); \
#   [print(t.name, n(t.schema()), len(t.actions), \
#   n({**t.schema(), 'inputSchema': {'type': 'object', 'oneOf': []}})) \
#   for t in build_tools(MagicMock()) \
#   if t.name in ('projects', 'epics', 'specs', 'tasks')]"
BASE_BYTES = 2_870
PER_ACTION_BYTES = 1_086


def _budget(n_actions: int) -> int:
    return BASE_BYTES + PER_ACTION_BYTES * n_actions


def _over_budget_message(name: str, size: int, budget: int) -> str:
    return f"{name} schema is {size} bytes, over its budget of {budget}"


@pytest.fixture()
def context(make_context, mock_api_client):
    return make_context(mock_api_client, default_team="team-1")


@pytest.fixture()
def projects_tools(context):
    return {t.name: t for t in build_tools(context) if t.name in DESIGN_ACTIONS}


def test_registered_once_without_duplicates(context):
    names = [tool.name for tool in build_tools(context)]
    assert len(names) == len(set(names))
    assert set(DESIGN_ACTIONS) <= set(names)
    registry = build_default_registry(context)
    listed = {d["name"] for d in registry.list_definitions()}
    assert set(DESIGN_ACTIONS) <= listed
    assert not {"work_items", "boards", "sprints"} & listed


def test_actions_match_the_design_list(projects_tools):
    actual = {name: tool.actions for name, tool in projects_tools.items()}
    assert actual == DESIGN_ACTIONS
    assert sum(len(actions) for actions in actual.values()) == 50
    for name, tool in projects_tools.items():
        schema_actions = [
            branch["properties"]["action"]["const"]
            for branch in tool.schema()["inputSchema"]["oneOf"]
        ]
        assert schema_actions == DESIGN_ACTIONS[name]
        for action in schema_actions:
            assert hasattr(tool, f"_handle_{action}"), (name, action)


def test_no_delete_or_free_status_actions(projects_tools):
    for tool in projects_tools.values():
        for action in tool.actions:
            assert not action.endswith("_delete")
            assert "status_set" not in action


@pytest.mark.parametrize("name", list(DESIGN_ACTIONS))
def test_schema_budget(projects_tools, name):
    tool = projects_tools[name]
    size = len(json.dumps(tool.schema(), ensure_ascii=False).encode())
    budget = _budget(len(tool.actions))
    assert size <= budget, _over_budget_message(name, size, budget)


def test_schema_budget_scales_with_actions():
    assert _budget(0) == BASE_BYTES
    assert _budget(3) - _budget(2) == PER_ACTION_BYTES
    message = _over_budget_message("specs", 30_000, _budget(19))
    assert message == f"specs schema is 30000 bytes, over its budget of {_budget(19)}"


def test_descriptions(projects_tools):
    for tool in projects_tools.values():
        description = tool.description
        assert "projects:update" in description
        assert "any member with projects:update can run" in description
        assert "owner" not in description.lower()
    specs = projects_tools["specs"].description
    assert "spec_approve (in_review only): ONLY when the user explicitly asks" in specs
    assert "Never approve on your own initiative" in specs
    assert "spec_context" in specs
    assert "spec_remove_approval removes only YOUR OWN approval" in specs
    assert "spec_validate" in specs
    assert "read (projects:select)" in specs
    assert "before spec_create and task_bulk_create" in specs


def test_no_new_prompts():
    names = {prompt.name for prompt in build_prompts()}
    assert not {n for n in names if n.startswith(("spec", "epic", "project"))}


async def test_server_instructions_mention_projects():
    ctx = MagicMock()
    ctx.api_client.get_profile.return_value = {}
    ctx.user_teams = []
    server = SimpleMcpServer(
        context=ctx, registry=MagicMock(), prompt_registry=MagicMock()
    )
    instructions = await server._build_auto_init_instructions()
    assert "`projects`, `epics`, `specs`, `tasks`" in instructions
    assert "Never call `spec_approve` unless the user explicitly asked" in instructions
    assert "`spec_context`" in instructions and "`task_next`" in instructions
    assert "no free status changes and no deletes" in instructions
